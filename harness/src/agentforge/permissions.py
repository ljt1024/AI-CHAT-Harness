import asyncio
from contextvars import ContextVar
import logging

from agentforge.models import new_id
from agentforge.policy import LEVELS, Decision, InterventionPolicy
from agentforge.sandbox.tools import SandboxTool

logger = logging.getLogger(__name__)

CANCEL_REASON = "Approval cancelled: the run was stopped."
ORPHAN_REASON = "The process restarted before this request was answered."


async def settle_orphan_approvals(store) -> int:
    """Close rows a previous process left waiting.

    `pending` is the one state that needs a live future: both doors write the
    row first and set the final status after the wait, so a row still `pending`
    at boot has nobody left to answer it and can never move again. Left alone it
    reads as "ten people are waiting for you" forever, while `GET /api/approvals`
    — which reads memory, not this collection — correctly shows nothing. Boot is
    the only safe moment to touch it: a fresh process has no pending futures yet.
    """
    settled = await store.db.approvals.update_many(
        {"status": "pending"},
        {"$set": {"status": "abandoned", "reason": ORPHAN_REASON}})
    return settled.modified_count

# Choices travel the same approval channel as the question, so they get the same
# size limits: the UI renders each one as a tap target, not as a paragraph.
MAX_OPTIONS = 8
MAX_OPTION_CHARS = 200

# Carries a human's answer from the permission gate back to the tool that asked for
# it. The gate and the tool run in the same task, so a context var reaches it.
current_answer: ContextVar[str | None] = ContextVar("agentforge_answer", default=None)


class ApprovalManager:
    def __init__(self, store, timeout=300, policy: InterventionPolicy | None = None):
        self.store, self.timeout = store, timeout
        self.policy = policy or InterventionPolicy()
        self.pending: dict[str, asyncio.Future] = {}
        # Approval id -> session that requested it. Lets a stopped run release
        # whatever is waiting on it instead of hanging until the timeout.
        self.owners: dict[str, str] = {}
        # Questions asked per session, so a model cannot interrogate forever.
        self.asked: dict[str, int] = {}
        # Request id -> "approve" or "input", so a reconnecting client can tell a
        # gate from a question.
        self.kinds: dict[str, str] = {}
        # Request id -> tool name, so "allow this tool for the rest of the session"
        # knows what it is granting without trusting the client.
        self.tools: dict[str, str] = {}
        # Request id -> may this grant be remembered at all? The server decides, so
        # a client cannot ask for a session-wide pass on a host shell command.
        self.grants: dict[str, bool] = {}
        # Session -> tools a human already approved for every later call. Held in
        # memory on purpose: a restart asks again rather than silently inheriting
        # a blanket permission.
        self.remembered: dict[str, set[str]] = {}

    def _workspace_root(self, tool):
        workspace = getattr(tool, "workspace", None)
        return getattr(workspace, "root", None)

    @staticmethod
    def clean_options(arguments: dict) -> list[str]:
        """Choices the human can tap as-is, trimmed to what one button can hold.

        Duplicates are dropped because two identical buttons are a broken UI, and
        order is kept because the model puts its recommendation first.
        """
        raw = arguments.get("options")
        if not isinstance(raw, (list, tuple)):
            return []
        cleaned: list[str] = []
        for item in raw:
            if not isinstance(item, str):
                continue
            text = item.strip()[:MAX_OPTION_CHARS].strip()
            if text and text not in cleaned:
                cleaned.append(text)
            if len(cleaned) >= MAX_OPTIONS:
                break
        return cleaned

    def _resolve_level(self, agent, tool, arguments):
        """Strictest of what the policy says and what the agent configuration says."""
        # "in_sandbox" means the container is actually running: a dead container must
        # not inherit the relaxed fallback, it fails closed through the normal rules.
        sandbox = getattr(tool, "sandbox", None)
        decision = self.policy.decide(tool.name, arguments, default_level=tool.permission,
                                      in_sandbox=isinstance(tool, SandboxTool)
                                      and bool(getattr(sandbox, "alive", False)),
                                      workspace_root=self._workspace_root(tool))
        if decision.level == "deny":
            # A policy denial outranks any agent configuration; otherwise an agent
            # could escalate a forbidden action into merely "needs approval".
            return decision
        agent_level = str(agent.permissions.get(tool.name, "auto"))
        if LEVELS.get(agent_level, 0) > LEVELS.get(decision.level, 0):
            return Decision(level=agent_level, kind=decision.kind, reason=decision.reason)
        return decision

    async def check(self, agent, tool, call, emit, session_id=""):
        decision = self._resolve_level(agent, tool, call.arguments)
        level = decision.level
        if level == "auto":
            return True
        # Every gate is worth one line: it explains why a run paused, and a
        # silent "auto" is the difference between a stuck run and a fast one.
        logger.info("permission session=%s tool=%s level=%s kind=%s reason=%s", session_id,
                    tool.name, level, decision.kind, decision.reason)
        if level == "rule":
            # Trust the real Docker isolation boundary, not command-text heuristics.
            # Host shell, installers and remote MCP tools never enter this rule.
            if tool.name == "run_command" and isinstance(tool, SandboxTool):
                return tool.sandbox.alive
            if tool.name == "write_file" and tool.source == "builtin":
                try:
                    path = tool.workspace.path(call.arguments["path"])
                    if any(part.startswith(".") for part in path.relative_to(tool.workspace.root).parts):
                        return False
                    return True
                except (ValueError, KeyError):
                    return False
            # A "rule" the policy does not know how to judge still stops and asks.
            return await self._confirm(tool, call, emit, session_id,
                                       Decision(level="confirm", reason="Not on the routine allowlist."))
        if level == "deny":
            await emit("approval_resolved", call_id=call.id, approved=False,
                       reason=decision.reason or "Denied by policy.")
            return False
        if decision.kind == "input":
            return await self._ask(agent, tool, call, emit, session_id, decision)
        if session_id and tool.name in self.remembered.get(session_id, set()):
            # The human already said "yes, this tool, this conversation". Denials
            # and policy stops never reach here, so a grant cannot widen them.
            logger.info("approval skipped session=%s tool=%s reason=remembered", session_id,
                        tool.name)
            return True
        return await self._confirm(tool, call, emit, session_id, decision)

    async def _ask(self, agent, tool, call, emit, session_id, decision):
        """The model is missing information. Fails open: no answer is a worse run, not an unsafe one."""
        current_answer.set(None)
        if not self.policy.input_enabled:
            return True
        question = str(call.arguments.get("question", "") or call.arguments.get("prompt", ""))
        allowed, refusal = self.policy.input_allowed(question)
        options = self.clean_options(call.arguments)
        if allowed:
            # A choice is still a request for information, so it is checked for the
            # same credential bait as the question: offering "paste your API key"
            # as a button does not make it a different question.
            for option in options:
                allowed, refusal = self.policy.input_allowed(option)
                if not allowed:
                    break
        if not allowed:
            current_answer.set(refusal)
            return True
        if self.asked.get(session_id, 0) >= self.policy.input_budget:
            current_answer.set("The human is not available for further questions; "
                               "continue with your best judgement.")
            return True
        identity = new_id()
        future = asyncio.get_running_loop().create_future()
        self.pending[identity] = future
        self.kinds[identity] = "input"
        if session_id:
            self.owners[identity] = session_id
            self.asked[session_id] = self.asked.get(session_id, 0) + 1
        # Both the record and the event carry the cleaned choices, so a page reload
        # cannot put back a duplicate or 400-character button.
        arguments = {**call.arguments, "options": options} if options else call.arguments
        record = {"id": identity, "tool_call_id": call.id, "tool": call.name,
                  "arguments": arguments, "status": "pending", "kind": "input"}
        if session_id:
            record["sessionId"] = session_id
        try:
            await self.store.put("approvals", record)
            await emit("await_input", call_id=identity, tool_call_id=call.id, tool=call.name,
                       question=question, options=options, arguments=arguments)
            timeout = decision.timeout if decision.timeout is not None else self.policy.input_timeout
            try:
                answered, answer = await asyncio.wait_for(future, timeout)
            except TimeoutError:
                answered, answer = False, ""
            current_answer.set(answer if answered and answer else "")
            logger.info("input session=%s tool=%s answered=%s", session_id, tool.name, answered)
            await self.store.put("approvals", {**record,
                "status": "answered" if answered else "skipped", "reason": answer})
            await emit("approval_resolved", call_id=identity, approved=answered, reason=answer)
            # Always continue: a missing answer must not look like a refusal.
            return True
        finally:
            self.pending.pop(identity, None)
            self.owners.pop(identity, None)
            self.kinds.pop(identity, None)

    async def _confirm(self, tool, call, emit, session_id, decision):
        identity = new_id()
        future = asyncio.get_running_loop().create_future()
        self.pending[identity] = future
        self.kinds[identity] = "approve"
        self.tools[identity] = tool.name
        if session_id:
            self.owners[identity] = session_id
        record = {"id": identity, "tool_call_id": call.id, "tool": call.name,
                  "arguments": call.arguments, "status": "pending", "kind": "approve"}
        # Any tool that reached this point may be granted for the rest of the
        # conversation. It used to be remote MCP tools only, on the theory that a
        # shell command can do something entirely different next time -- true, but
        # it left the reader approving the same `run_command` or `write_file`
        # twenty times in one task, which trains them to click through without
        # reading. The boundary that matters is not "how many prompts", it is that
        # a remembered tool is remembered as a *tool*, never as a set of arguments,
        # and that remembering cannot widen anything else: a policy denial returns
        # above this method before `remembered` is ever consulted, so a rule that
        # forbids the next call still forbids it, and the grant lives in memory
        # only -- a restart or a new conversation asks again.
        rememberable = bool(session_id)
        self.grants[identity] = rememberable
        if session_id:
            record["sessionId"] = session_id
        try:
            await self.store.put("approvals", record)
            await emit("await_approval", call_id=identity, tool_call_id=call.id,
                       tool=call.name, arguments=call.arguments, reason=decision.reason,
                       rememberable=rememberable)
            timeout = decision.timeout if decision.timeout is not None else self.timeout
            try:
                approved, reason = await asyncio.wait_for(future, timeout)
            except TimeoutError:
                approved, reason = False, "Approval timed out; denied by default."
            logger.info("approval session=%s tool=%s approved=%s reason=%s", session_id,
                        tool.name, approved, reason)
            await self.store.put("approvals", {**record,
                "status": "approved" if approved else "denied", "reason": reason})
            await emit("approval_resolved", call_id=identity, approved=approved, reason=reason)
            return approved
        finally:
            self.pending.pop(identity, None)
            self.owners.pop(identity, None)
            self.kinds.pop(identity, None)
            self.tools.pop(identity, None)
            self.grants.pop(identity, None)

    def resolve(self, call_id: str, approved: bool, reason: str = "", remember: bool = False):
        future = self.pending.get(call_id)
        if future is None or future.done():
            raise ValueError("Approval is expired or already resolved.")
        if remember and approved is True and self.grants.get(call_id):
            session_id = self.owners.get(call_id)
            tool_name = self.tools.get(call_id)
            if session_id and tool_name:
                self.remembered.setdefault(session_id, set()).add(tool_name)
                logger.info("approval remembered session=%s tool=%s", session_id, tool_name)
        future.set_result((approved is True, reason))

    def pending_list(self):
        """Snapshot of the requests still waiting for a decision."""
        return [{"id": identity, "sessionId": self.owners.get(identity, ""),
                 "kind": self.kinds.get(identity, "approve")}
                for identity, future in self.pending.items() if not future.done()]

    def cancel_session(self, session_id: str):
        """Deny everything a session is waiting on so its run can unwind."""
        cancelled = []
        for identity, owner in list(self.owners.items()):
            if owner != session_id:
                continue
            future = self.pending.get(identity)
            if future is None or future.done():
                continue
            future.set_result((False, CANCEL_REASON))
            cancelled.append(identity)
        self.asked.pop(session_id, None)
        return cancelled

    def forget_session(self, session_id: str):
        """Session-scoped grants die with the session they were given to."""
        return bool(self.remembered.pop(session_id, None))

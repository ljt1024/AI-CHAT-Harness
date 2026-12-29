import { languageHeaders } from '@/app/i18n';
import { v4 as uuidv4 } from 'uuid';
import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import ChatHeaderOperate from '@/shared/components/ChatHeaderOperate';
import MessageItem from '@/shared/components/MessageItem';
import Sidebar from '@/shared/components/Sidebar';
import Share from '@/shared/components/Share';
import Dialog from '@/shared/components/Dialog';
import ChatInputControl from '@/shared/components/ChatInputControl';
import ArrowDownIcon from '@/shared/assets/arrowDown.svg?react';
import { useChat, useChatDispatch } from '@/app/providers/ChatContext';
import { useAuth } from '@/app/providers/AuthContext';
import { useLanguage } from '@/app/providers/LanguageContext';
import { newChat, storageMessages, storageMessagesDelete, ensureAgentTurnId, removeLastAssistantMessage, dropLastTurn, rememberPendingTurn, readPendingTurn, forgetPendingTurn, rememberConversationOwner, readConversationOwner, GUEST_OWNER, Message, PendingTurn, getSelectId, getMessageByCovId } from '@/shared/utils/localMessages'
import { MODEL_STORAGE_KEY, AGENT_STORAGE_KEY, SHOW_SANDBOX_AND_SKILLS_UI } from './constants';
import { SSEData } from './types';
import { useChatModels } from './hooks/useChatModels';
import { UPLOAD_ACCEPT, useSessionFiles } from './hooks/useFileUpload';
import { useStickToBottom, SCROLL_BTN_DISTANCE } from './hooks/useStickToBottom';
import { usePreviewResize } from './hooks/usePreviewResize';
import { streamAgents, resumeAgentStream, stopSession, fetchSessionContext } from '@/features/agents/api';
import { ApiError, isGuestLimit, notifyGuestLimit } from '@/infrastructure/api';
import { ApprovalCard, type Approval } from '@/features/agents/components/ApprovalCard';
import type { MessageApproval } from '@/shared/utils/localMessages';
import { CapabilitiesPanel, type CapabilitySelection } from '@/features/agents/components/CapabilitiesPanel';
import type { AgentArtifact, AgentEvent } from '@/features/agents/types';
import { ArtifactPreviewPanel } from '@/features/agents/components/ArtifactPreviewPanel';
import { PreviewTabBar } from '@/features/agents/components/PreviewTabBar';
import { AgentPicker } from '@/features/agents/components/AgentPicker';
import { useAgents } from '@/features/agents/hooks/useAgents';
import { useSkillCatalog } from '@/features/agents/hooks/useSkillCatalog';
import {
  buildContextMessages,
  cloneMessage,
  isImageAttachment,
  toRequestMessage
} from './utils';

import { WelcomeMascot } from './components/WelcomeMascot';
import { APP_NAME } from '@/shared/config/brand';
import './chat.css';

/**
 * At or below 1100px the preview is a second view of the workspace rather than a
 * pane beside it, so auto-opening one while an artifact streams in would swap the
 * conversation out from under someone still reading the reply. Manual opens from
 * artifact cards stay allowed at any width — that is a request, not a guess.
 */
const canAutoOpenPreview = () => window.matchMedia('(min-width: 1101px)').matches;

const ChatAI: React.FC = () => {
  const controllerRef = useRef<AbortController | null>(null);
  // A page that produced a turn of its own already knows what became of it, so
  // it never asks the server to replay one -- that would delete the bubble it
  // just rendered a failure into.
  const startedTurnRef = useRef(false);
  // Set the moment the document starts going away, so a stream torn down by a
  // reload is not reported as a failed turn: the run is still alive on the
  // server, and the next page collects it.
  const leavingRef = useRef(false);
  // A turn the server refused for want of an owner is re-sent once, in a new
  // conversation. Remembering which turn already moved is what stops a refused
  // re-send from moving again, and again, for as long as the reader keeps looking.
  const forkedTurnRef = useRef('');
  const chatApiUrl = ((import.meta as any).env.VITE_CHAT_BASE_URL || '/api/chat/completions') as string
  const [inputText, setInputText] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [sandbox, setSandbox] = useState(true);
  const [capabilities, setCapabilities] = useState<CapabilitySelection>({ skills: [], mcp_servers: [] });
  const [loadedSkills, setLoadedSkills] = useState<string[]>([]);
  const [skillCatalogVersion, setSkillCatalogVersion] = useState(0);
  const [pendingSkillSession, setPendingSkillSession] = useState<CapabilitySelection | null>(null);
  const [approvals, setApprovals] = useState<(Approval & { sessionId: string })[]>([]);
  const [isAgentMode, setIsAgentMode] = useState(() => localStorage.getItem('chat.agentMode') === 'true');
  // Which stored definition runs this conversation; empty means the built-in one.
  const [selectedAgentId, setSelectedAgentId] = useState(() => localStorage.getItem(AGENT_STORAGE_KEY) || '');
  const [liveFiles, setLiveFiles] = useState<{ sessionId: string; files: AgentArtifact[] }>({ sessionId: '', files: [] });
  // Every file the reader opened, not just the one on screen: switching between a
  // report and its stylesheet must not close the first one. `activeId` decides
  // which tab the body renders.
  const [openedFiles, setOpenedFiles] = useState<{ sessionId: string; tabs: AgentArtifact[]; activeId: string } | null>(null);
  // Below the split threshold the preview replaces the chat instead of sitting
  // beside it, so the strip needs a way back; above it this flag changes nothing.
  const [isChatView, setIsChatView] = useState(false);
  const openPreview = useCallback((artifact: AgentArtifact) => {
    const sessionId = getSelectId() || '';
    setOpenedFiles(previous => {
      const same = previous?.sessionId === sessionId ? previous : null;
      const existing = same ? same.tabs.findIndex(file => file.fileId === artifact.fileId) : -1;
      if (same && existing >= 0) {
        // The same report can be linked from several messages, so re-opening it
        // focuses its tab instead of stacking a second copy.
        return { ...same, tabs: same.tabs.map((file, position) => position === existing ? artifact : file),
          activeId: artifact.fileId };
      }
      return { sessionId, tabs: [...(same?.tabs || []), artifact], activeId: artifact.fileId };
    });
    setIsChatView(false);
  }, []);
  const closePreviewTab = useCallback((fileId: string) => {
    setOpenedFiles(previous => {
      if (!previous) return previous;
      const index = previous.tabs.findIndex(file => file.fileId === fileId);
      if (index < 0) return previous;
      const tabs = previous.tabs.filter(file => file.fileId !== fileId);
      if (!tabs.length) return null;
      // Closing the active tab hands the body to the neighbour on the right, or to
      // the last one left when it was at the end. Never to a blank pane.
      const activeId = previous.activeId === fileId
        ? tabs[Math.min(index, tabs.length - 1)].fileId : previous.activeId;
      return { ...previous, tabs, activeId };
    });
  }, []);
  const selectPreviewTab = useCallback((fileId: string) => {
    setOpenedFiles(previous => previous ? { ...previous, activeId: fileId } : previous);
    setIsChatView(false);
  }, []);
  const [isShowScrollBtn, setIsShowScrollBtn] = useState(false)
  const [isShowShare, setIsShowShare] = useState(false)
  const [shareTargetElement, setShareTargetElement] = useState<HTMLElement | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const { containerRef: messagesRef, follow: followStream, scrollToBottom: scrollMessagesToBottom, distanceToBottom } = useStickToBottom();
  const streamFrameRef = useRef<number | null>(null)
  const streamTimerRef = useRef<number | null>(null)
  const streamLastPaintRef = useRef(0)
  const streamPendingMessageRef = useRef<Message | null>(null)
  const { t } = useLanguage()
  const { panelsRef, splitterProps } = usePreviewResize(t('preview.resize'));
  const { user, status, guest, signOut, askToSignIn, spendTurn, refresh } = useAuth()
  const { messages } = useChat()
  const activeSessionId = getSelectId();
  // The runtime measures the live transcript; keep it per session so switching
  // conversations never shows another session's headroom.
  const [contextUsage, setContextUsage] = useState<{ sessionId: string; tokens: number; window: number } | null>(null);
  // Starting a new conversation clears the messages but keeps selectCovId pointing
  // at the previous one until the first message is sent, so the session alone is
  // not proof that this view owns the reading: require actual history too.
  const activeContextUsage = contextUsage?.sessionId === activeSessionId && messages.length > 0
    ? { tokens: contextUsage.tokens, window: contextUsage.window } : null;
  const measuredSessionId = contextUsage?.sessionId;
  const sessionApprovals = approvals.filter(approval => approval.sessionId === activeSessionId);
  const pendingApprovals = sessionApprovals.filter(approval => approval.status === 'pending');
  const pendingApproval = pendingApprovals[0];
  const composerRef = useRef<HTMLDivElement>(null);
  const approvalFocusSession = useRef<string | null>(null);
  const dispatch = useChatDispatch()
  const previewTabs = openedFiles?.sessionId === activeSessionId ? openedFiles : null
  const previewArtifact = !pendingApproval && messages.length
    ? previewTabs?.tabs.find(file => file.fileId === previewTabs.activeId) || previewTabs?.tabs[0] || null
    : null
  const previewArtifacts = [...messages.flatMap(message => message.artifacts || []), ...(liveFiles.sessionId === activeSessionId ? liveFiles.files : [])]
  if (previewArtifact && !previewArtifacts.some(file => file.fileId === previewArtifact.fileId)) previewArtifacts.push(previewArtifact)
  const isNewConversation = messages.length === 0 && localStorage.getItem('isNewCov') === 'true'
  const lastMessage = messages[messages.length - 1]
  // The assistant bubble renders its own live state (agent activity line or caret),
  // so the extra dot row would only add a block that pops in and out mid-stream.
  const showTypingIndicator = isLoading && !pendingApproval
    && !lastMessage?.agentStatus && !lastMessage?.content && !lastMessage?.reasoning_content
  useEffect(() => {
    if (pendingApproval) approvalFocusSession.current = activeSessionId;
    else if (!isLoading && approvalFocusSession.current === activeSessionId) {
      composerRef.current?.querySelector('textarea')?.focus();
      approvalFocusSession.current = null;
    }
  }, [pendingApproval, activeSessionId, isLoading]);
  useEffect(() => {
    const draft = isNewConversation || !activeSessionId;
    // The sandbox checkbox is hidden, so new conversations always use Docker while existing
    // conversations keep the environment they were created with (switching is refused by the API).
    setSandbox(draft || localStorage.getItem(`chat.sandbox.${activeSessionId}`) === 'true');
    try {
      // With the panel hidden there is no way to change selections, so do not resend them.
      const saved = JSON.parse(draft || !SHOW_SANDBOX_AND_SKILLS_UI ? '{}'
        : localStorage.getItem(`chat.capabilities.${activeSessionId}`) || '{}');
      setCapabilities({ skills: Array.isArray(saved.skills) ? saved.skills : [],
        mcp_servers: Array.isArray(saved.mcp_servers) ? saved.mcp_servers : [] });
      const loaded = JSON.parse(draft ? '[]' : localStorage.getItem(`chat.loadedSkills.${activeSessionId}`) || '[]');
      setLoadedSkills(Array.isArray(loaded) ? loaded : []);
    } catch { setCapabilities({ skills: [], mcp_servers: [] }); setLoadedSkills([]); }
  }, [activeSessionId, isNewConversation]);
  // A reload drops the in-memory reading but not the run, so ask the backend for the
  // one it committed; otherwise the gauge stays empty until the next message.
  useEffect(() => {
    // While a run is in flight the gauge is fed by the stream's `memory` events, and
    // the first turn's session row is not committed yet — asking now would answer 404
    // and paint a red line in a console that has nothing wrong with it.
    if (!activeSessionId || !messages.length || isLoading || measuredSessionId === activeSessionId) return;
    const controller = new AbortController();
    void fetchSessionContext(activeSessionId, controller.signal).then(saved => {
      if (saved) setContextUsage({ sessionId: activeSessionId, ...saved });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [activeSessionId, messages.length, isLoading, measuredSessionId]);
  const hasSelectedConversation = Boolean(getSelectId())
  const isWelcomeConversation = messages.length === 0 && (isNewConversation || !hasSelectedConversation)
  const selectedConversation = useMemo(() => {
    if (isNewConversation) return null
    const selectId = getSelectId()
    if (!selectId) return null
    return getMessageByCovId(selectId).curMessage
  }, [messages, isNewConversation])
  // A conversation remembers the account whose turns it holds (see
  // `rememberConversationOwner`). When that account is not the one looking at the
  // page the transcript is a dead end -- but only on the door that checks it.
  // `id: null` means "an account, name unknown", the state a 404 leaves behind
  // when the page never learned which one.
  const conversationOwner = useMemo(
    () => (activeSessionId ? readConversationOwner(activeSessionId) : null),
    [activeSessionId, messages.length, user?.id],
  )
  // `GUEST_OWNER` is a conversation this browser started while signed out: it is
  // the visitor's own, so it is never "somebody else's". The trial transcript
  // moves with the account at sign-in, which is why it stays usable afterwards.
  const accountMissing = Boolean(conversationOwner && conversationOwner.id !== GUEST_OWNER
    && (!user || (conversationOwner.id && conversationOwner.id !== user.id)))
  const {
    models,
    isModelsLoading,
    isBackendUnavailable,
    setSelectedModelId,
    selectedModel,
    selectedModelId,
    selectedModelName,
    supportsImageUnderstanding,
    modelSupportsThinking,
    isThinkingEnabled,
    onToggleThinking
  } = useChatModels({
    chatApiUrl,
    selectedConversation,
    isLoading,
    defaultDescription: t('chat.defaultDescription')
  })
  const isImageModel = selectedModel?.supportsImageGeneration === true;
  // Only the agent door looks the session up in the database; a plain completion
  // keys its stream by the id and has no row to own, so a guest may keep using a
  // plain conversation it inherited. Asking for the account there would refuse
  // something that works.
  const agentDoor = isImageModel || (isAgentMode && selectedModel?.supportsTools !== false)
  // Only a signed-in reader is stopped at the composer: they can bring the right
  // account back, so refusing early is cheaper than spending a turn to be told
  // `Session not found.`. A visitor has no account to return to and still owns
  // trial turns -- for them the transcript moves to a conversation the server
  // will accept (see the 404 branch of `requestAgentReply`) instead of a dialog.
  const needsAccount = accountMissing && agentDoor && Boolean(user)
  const { agents: availableAgents } = useAgents();
  // What the `/` menu may offer: the shared built-ins plus whatever this account
  // installed. Guests cannot load a skill (it needs a sandbox and an account), so
  // the list stays empty for them instead of showing a menu that refuses.
  //
  // Agent mode is deliberately not part of the condition: the menu is how a
  // plain conversation discovers that skills exist at all. Picking one turns
  // agent mode on (see `attachSkill`), which is the same trade attaching a file
  // already makes -- the list is a door, not a reward for finding the toggle.
  const skillOptions = useSkillCatalog(
    Boolean(user) && !isImageModel && selectedModel?.supportsTools !== false,
    skillCatalogVersion);
  // Signed out, the `/` menu is a single row that opens the sign-in dialog: the
  // catalogue endpoint refuses visitors, and a slash that does nothing reads as
  // a missing feature rather than as a door.
  const skillMenuLocked = !user && !isImageModel && selectedModel?.supportsTools !== false;
  // The bubble is signed by whatever actually answered: a stored agent, or the
  // model running the built-in one.
  const botName = availableAgents.find(agent => agent.id === selectedAgentId)?.name || selectedModelName;
  // "Use" on the agents page opens this page with ?agent=<id>: that means start a
  // conversation with it, not attach it to whatever conversation happened to be
  // open. The parameter is consumed once so a reload does not clear the view again.
  //
  // It has to claim the selection for this commit, because the restore effect
  // below runs after it in the same one and still sees the messages of the
  // conversation being left behind: its condition (`isNewConversation`) is
  // computed from the old render, so it would read `chat.agent.<old session>`
  // and immediately overwrite the requested agent with the previous one. The
  // picker flipped back to the built-in agent and the turn ran the old
  // definition -- the new agent could never answer, which looked like every
  // agent behaving identically.
  const agentFromRoute = useRef(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('agent')) return;
    const requested = params.get('agent') || '';
    const id = requested === 'default' ? '' : requested;
    agentFromRoute.current = true;
    setSelectedAgentId(id);
    localStorage.setItem(AGENT_STORAGE_KEY, id);
    localStorage.setItem('isNewCov', 'true');
    dispatch({ type: 'clearMessages' });
    window.history.replaceState({}, '', window.location.pathname);
  }, [dispatch]);
  // A stored definition fixes the session's tools, model and limits, so the
  // server refuses to change it mid-conversation; reopening a conversation must
  // therefore show the agent it was actually started with.
  useEffect(() => {
    // The clear above lands in the next render; from then on the requested agent
    // is the one this draft will run, so the pin is no longer needed.
    if (isNewConversation) { agentFromRoute.current = false; return; }
    if (agentFromRoute.current || !activeSessionId) return;
    setSelectedAgentId(localStorage.getItem(`chat.agent.${activeSessionId}`) || '');
  }, [activeSessionId, isNewConversation]);
  // Choosing an agent means running it: the plain completion path would ignore
  // the definition entirely. Covers every way an agent can become selected (the
  // picker, ?agent= from the agents page, a restored conversation).
  useEffect(() => {
    if (!selectedAgentId || isAgentMode) return;
    setIsAgentMode(true);
    localStorage.setItem('chat.agentMode', 'true');
  }, [selectedAgentId, isAgentMode]);
  const selectCapabilities = (next: CapabilitySelection) => {
    if (next.skills.length && !sandbox && messages.length) {
      setPendingSkillSession(next);
      return;
    }
    if (next.skills.length) setSandbox(true);
    setCapabilities(next);
  };
  // Picking a skill from the `/` menu. Attaching one needs the sandbox, which a
  // conversation that already started without it cannot switch to — that is the
  // dialog `selectCapabilities` opens, and the new session inherits the selection.
  // Outside agent mode there is no sandbox at all, so the pick switches modes
  // first; otherwise the chip would show while the run ignored it.
  const attachSkill = (id: string) => {
    if (capabilities.skills.includes(id) || capabilities.skills.length >= 8) return;
    if (!isAgentMode) {
      setIsAgentMode(true);
      localStorage.setItem('chat.agentMode', 'true');
    }
    selectCapabilities({ ...capabilities, skills: [...capabilities.skills, id] });
  };
  // Removing one only ever narrows the run, so it needs no new session.
  const detachSkill = (id: string) => setCapabilities(current => ({
    ...current, skills: current.skills.filter(item => item !== id) }));
  const skillProps = {
    skillOptions,
    skillMenuLocked,
    selectedSkills: capabilities.skills,
    onSelectSkill: attachSkill,
    onRemoveSkill: detachSkill,
  };
  const prepareSkillSession = () => {
    if (messages.length) setPendingSkillSession(capabilities);
    else setSandbox(true);
  };
  const confirmSkillSession = () => {
    if (!pendingSkillSession) return;
    newChat({ id: selectedModelId, name: selectedModelName });
    const id = getSelectId();
    localStorage.setItem('isNewCov', 'false');
    localStorage.setItem(`chat.sandbox.${id}`, 'true');
    localStorage.setItem(`chat.capabilities.${id}`, JSON.stringify(pendingSkillSession));
    setSandbox(true);
    setCapabilities(pendingSkillSession);
    setPendingSkillSession(null);
    dispatch({ type: 'clearMessages' });
    dispatch({ type: 'getCovList' });
  };
  // Files are read by tools inside the conversation's workspace, so the
  // affordance follows tool support and a real account, not the model's
  // native file API (which DeepSeek does not have). Visibility and permission
  // are separate: the paperclip shows whenever the model can read a file, and a
  // visitor who taps it is asked to sign in rather than finding nothing there.
  const modelReadsFiles = selectedModel?.supportsTools !== false;
  const canAttachFiles = Boolean(user) && modelReadsFiles;
  // A reader attaches the file before writing the question, but the conversation
  // id is minted by the first send. Attaching therefore starts the conversation
  // the same way sending does, instead of refusing until something is typed.
  const ensureConversation = (): string => {
    const currentId = getSelectId();
    const current = currentId ? getMessageByCovId(currentId).curMessage : null;
    if (!currentId || !current || current.data.length || localStorage.getItem('isNewCov') === 'true') {
      newChat({ id: selectedModelId, name: selectedModelName });
    }
    localStorage.setItem('isNewCov', 'false');
    dispatch({ type: 'getCovList' } as any);
    return getSelectId() || '';
  };
  const {
    uploadedFiles,
    isUploadingFile,
    fileIds,
    onUploadFile,
    onRemoveUploadedFile
  } = useSessionFiles({
    sessionId: activeSessionId || '',
    // Files only mean something when the run has tools to read them and an
    // account to own them: an anonymous owner id is free to mint, so the server
    // refuses uploads from a visitor. The button stays visible for them; this
    // flag is what keeps the list request and the upload itself off the wire.
    enabled: canAttachFiles,
    isLoading,
    ensureSession: ensureConversation
  })

  // A file is only useful where a tool can open it, and the plain completion
  // path has no tools. Attaching therefore selects the workspace instead of
  // uploading into a mode that would silently ignore the file -- the same thing
  // choosing an agent does.
  const attachFile = (file: File) => {
    if (!isAgentMode) {
      setIsAgentMode(true);
      localStorage.setItem('chat.agentMode', 'true');
    }
    void onUploadFile(file);
  }

  const handleInputChange = (value: string) => {
    setInputText(value);
  }

  // 跟随流式输出的滚动：仅在用户停留底部时贴底，避免每一帧重置平滑滚动
  const scrollToBottom = (behavior: ScrollBehavior = 'auto') => {
    scrollMessagesToBottom(behavior);
  };

  /** Streaming repaints are capped at ~30fps so text growth stays smooth instead of jittery. */
  const STREAM_PAINT_INTERVAL = 32;

  const cancelStreamRender = () => {
    if (streamTimerRef.current !== null) {
      window.clearTimeout(streamTimerRef.current)
      streamTimerRef.current = null
    }
    if (streamFrameRef.current !== null) {
      cancelAnimationFrame(streamFrameRef.current)
      streamFrameRef.current = null
    }
  }

  const paintStream = () => {
    streamFrameRef.current = null
    streamLastPaintRef.current = performance.now()
    const pendingMessage = streamPendingMessageRef.current
    if (!pendingMessage) return
    dispatch({
      type: 'addMessages',
      messages: cloneMessage(pendingMessage)
    } as any)
  }

  const flushStreamRender = () => {
    cancelStreamRender()
    paintStream()
  }

  const scheduleStreamRender = () => {
    if (streamTimerRef.current !== null || streamFrameRef.current !== null) return
    const wait = Math.max(0, STREAM_PAINT_INTERVAL - (performance.now() - streamLastPaintRef.current))
    streamTimerRef.current = window.setTimeout(() => {
      streamTimerRef.current = null
      streamFrameRef.current = requestAnimationFrame(paintStream)
    }, wait)
  }

  useEffect(() => {
    dispatch({type: 'getLastMessages'})
    const messagesRefCurrent = messagesRef.current
    if (!messagesRefCurrent) return
    const handleMessagesScroll = () => {
      setIsShowScrollBtn(distanceToBottom() >= SCROLL_BTN_DISTANCE)
    }

    messagesRefCurrent.addEventListener('scroll', handleMessagesScroll)

    return () => {
      messagesRefCurrent.removeEventListener('scroll', handleMessagesScroll)
    }
  }, [distanceToBottom])

  useEffect(() => {
    // `pagehide` fires before the document is torn down and covers reload, close
    // and back/forward; the React cleanup alone is not guaranteed to run first.
    const markLeaving = () => { leavingRef.current = true }
    window.addEventListener('pagehide', markLeaving)
    return () => {
      window.removeEventListener('pagehide', markLeaving)
      markLeaving()
      controllerRef.current?.abort();
      cancelStreamRender()
    }
  }, [])

  // Scroll events alone leave the button stale: a reflowed table or an expanded
  // step group changes the distance without scrolling anything.
  useEffect(() => {
    if (isWelcomeConversation || messages.length === 0) {
      setIsShowScrollBtn(false)
      return
    }
    const frame = requestAnimationFrame(() => setIsShowScrollBtn(distanceToBottom() >= SCROLL_BTN_DISTANCE))
    return () => cancelAnimationFrame(frame)
  }, [isWelcomeConversation, messages, distanceToBottom])

  // The jump button floats above the composer, so its offset has to follow that
  // box: it was hardcoded to 160px and got buried under a multi-line draft or an
  // inline approval card.
  useEffect(() => {
    const composer = composerRef.current
    const panel = messagesRef.current?.parentElement
    if (!composer || !panel) return
    const sync = () => panel.style.setProperty('--composer-height', `${composer.offsetHeight}px`)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(composer)
    return () => observer.disconnect()
  }, [isWelcomeConversation, pendingApproval, messagesRef])

  useEffect(() => {
    followStream();
  }, [messages, followStream]);


  const getLoadingMessage = (): Message => ({
    content: isThinkingEnabled ? '' : t('chat.loading'),
    reasoning_content: '',
    reasoningPending: isThinkingEnabled,
    isBot: true,
    timestamp: new Date().toISOString(),
    isLoading: true,
    role: 'assistant'
  })

  const requestAssistantReply = async (
    userMessage: Message,
    appendUserMessage: boolean,
    historyMessages: Message[]
  ) => {
    // Named before the request goes out: the server commits the finished answer
    // under this turn, so a page that comes back after a restart can ask for it
    // by name instead of guessing from the transcript tail.
    const turnId = uuidv4()
    let assistantMessage = getLoadingMessage()
    assistantMessage.agentTurnId = turnId
    const currentConversationModel = {
      id: selectedModelId,
      name: selectedModelName
    }

    if (appendUserMessage) {
      storageMessages(userMessage, currentConversationModel)
      dispatch({
        type: 'addMessages',
        messages: [userMessage, assistantMessage]
      } as any)
    } else {
      dispatch({
        type: 'addMessages',
        messages: [assistantMessage]
      } as any)
    }

    setIsLoading(true);
    let reasoningStarted: number | undefined;
    const finishReasoning = () => {
      assistantMessage.reasoningPending = false;
      if (reasoningStarted !== undefined) {
        assistantMessage.reasoningDurationMs = (assistantMessage.reasoningDurationMs || 0) + Math.max(0, performance.now() - reasoningStarted);
        reasoningStarted = undefined;
      }
    };
    const requestController = new AbortController();
    controllerRef.current = requestController;

    try {
      streamPendingMessageRef.current = null
      cancelStreamRender()
      const firstAttachment = userMessage.attachments?.[0]
      const requestMode = userMessage.attachmentRequestType
        || (supportsImageUnderstanding && isImageAttachment(firstAttachment) ? 'image_url' : undefined)
        || (firstAttachment?.fileId ? 'file_id' : undefined)
      const requestMessage = toRequestMessage(userMessage, {
        includeImageAttachments: requestMode === 'image_url',
        truncateContent: false
      }) || {
        role: userMessage.role,
        content: userMessage.content
      }
      const requestMessages = buildContextMessages(
        historyMessages,
        requestMessage,
        supportsImageUnderstanding
      )
      const requestBody: Record<string, any> = {
        messages: requestMessages,
        "model": selectedModelId,
        // The completion door keys its in-memory stream and its committed turn
        // by these, so the page that comes back from a reload can ask for the
        // answer it lost.
        "sessionId": getSelectId(),
        "turnId": turnId,
        "thinking": isThinkingEnabled,
        "frequency_penalty": 0,
        "presence_penalty": 0,
        "response_format": {
          "type": "text"
        },
        "stop": null,
        "stream": true,
        "stream_options": null,
        "temperature": 1,
        "top_p": 1,
        "tools": null,
        "tool_choice": "none",
        "logprobs": false,
        "top_logprobs": null
      }
      if (requestMode === 'file_id' && firstAttachment?.fileId) {
        requestBody.fileIds = [firstAttachment.fileId]
        requestBody.fileId = firstAttachment.fileId
      }

      // Written down before the request goes out: if this document dies while
      // the answer is still being produced, the next page needs a reason to ask
      // the server for it -- the transcript alone cannot tell a killed turn from
      // an answered one.
      startedTurnRef.current = true
      const plainSessionId = getSelectId()
      if (plainSessionId) {
        rememberPendingTurn(plainSessionId, turnId)
        rememberConversationOwner(plainSessionId, user
          ? { id: user.id, name: user.displayName || user.username }
          : { id: GUEST_OWNER })
      }
      const response = await fetch(chatApiUrl, {
        signal: requestController.signal,
        method: 'POST',
        headers: { ...languageHeaders(), 'Content-Type': 'application/json', Accept: "text/event-stream", Authentication: 'bearer' },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok || !response.body) {
        const payload = await response.json().catch(() => ({}));
        // A refused trial turn is not a generic 403: the visitor is out of free
        // questions, and the dialog that says so is the only useful answer. The
        // reason is on the detail object, which the message reader would flatten
        // into "403".
        if (isGuestLimit(payload.detail)) notifyGuestLimit();
        throw new Error(payload.msg || payload.error?.message ||
          (typeof payload.detail === 'string' ? payload.detail : t('error.status', { status: response.status })))
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      assistantMessage = {
        content: '',
        reasoning_content: '',
    reasoningPending: isThinkingEnabled,
        isBot: true,
        timestamp: new Date().toISOString(),
        usage: undefined,
        isLoading: true,
        role: 'assistant'
      }

      let streamBuffer = ''
      const scheduleAssistantRender = () => {
        streamPendingMessageRef.current = assistantMessage
        scheduleStreamRender()
      }
      const flushAssistantRender = () => {
        streamPendingMessageRef.current = assistantMessage
        flushStreamRender()
      }
      let streamCompleted = false;
      const parseSSEEvent = (event: string) => {
        const lines = event
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n')
        if (!lines) return
        // sse最终以'data: [DONE]'结束
        if (lines === '[DONE]') {
          streamCompleted = true;
          finishReasoning();
          assistantMessage.isLoading = false
          flushAssistantRender()
          return
        }
        const data: SSEData = JSON.parse(lines);
        if (data.error) throw new Error(data.error.message || t('error.request'));
        if (data.usage) {
          assistantMessage.usage = data.usage
        }

        const delta = data.choices?.[0]?.delta;
        if (delta?.reasoning_content) {
          reasoningStarted ??= performance.now();
          assistantMessage.reasoning_content += delta.reasoning_content;
        }
        if (delta?.content) {
          finishReasoning();
          assistantMessage.content += delta.content;
        }
        scheduleAssistantRender();
      }

      // 持续读取流数据
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        streamBuffer += decoder.decode(value, { stream: true });
        streamBuffer = streamBuffer.replace(/\r\n/g, '\n')
        const events = streamBuffer.split("\n\n");
        streamBuffer = events.pop() || ''
        for (const event of events) {
          if (event.trim() === "") continue;
          parseSSEEvent(event);
        }
      }
      streamBuffer += decoder.decode()
      streamBuffer = streamBuffer.replace(/\r\n/g, '\n')
      if (streamBuffer.trim()) {
        parseSSEEvent(streamBuffer)
      }
      if (!streamCompleted) throw new Error(t('error.incompleteStream'));
      finishReasoning();
      assistantMessage.isLoading = false
      flushAssistantRender()
      reader.releaseLock();
      storageMessages(cloneMessage(assistantMessage), currentConversationModel)
      // The answer is on disk, so there is nothing left to rejoin.
      forgetPendingTurn(getSelectId() || '')
    } catch (error: any) {
      // A reload is not a failure. The document teardown is what tore this stream
      // down; the server kept producing and the next page rejoins through
      // `/sessions/{id}/events`. Storing "network error" here would put a failed
      // answer over the one still arriving.
      if (leavingRef.current) return
      console.log(error)
      finishReasoning();
      assistantMessage.isLoading = false;
      assistantMessage.reasoningInterrupted = true;
      if (error.name !== 'AbortError') {
        assistantMessage.isError = true;
        const failure = error instanceof Error ? error.message : t('error.request');
        // The bubble starts as a "thinking" placeholder; on a failure that
        // placeholder is not part of the answer, so it is replaced instead of
        // being read as the first line of the error.
        const body = assistantMessage.content === t('chat.loading') ? '' : assistantMessage.content;
        assistantMessage.content = body.trim() ? `${body}\n\n${failure}` : failure;
      }
      cancelStreamRender();
      streamPendingMessageRef.current = null;
      dispatch({ type: 'addMessages', messages: cloneMessage(assistantMessage) });
      storageMessages(cloneMessage(assistantMessage), currentConversationModel);
      // The failure is in the transcript now, so a reload has nothing to fetch.
      forgetPendingTurn(getSelectId() || '')
    } finally {
      scrollToBottom()
      setIsLoading(false);
      // 更新会话列表
      dispatch({
        type: 'getCovList'
      } as any)
      localStorage.setItem('isNewCov', 'false')
    }
  }

  // One handler for the two ways a run reaches the page: the live POST and the
  // replay a reloaded tab asks for. They have to render identically, or coming
  // back to a running answer would show a different transcript than staying.
  const applyAgentEvent = (sessionId: string, event: AgentEvent, assistant: Message,
    render: () => void) => {
    if (event.type === 'skill_installed') setSkillCatalogVersion(version => version + 1);
    if (event.type === 'skill_deleted') {
      const removed = event.skill_id;
      setSkillCatalogVersion(version => version + 1);
      setCapabilities(current => ({ ...current, skills: current.skills.filter(id => id !== removed) }));
      setLoadedSkills(items => {
        const next = items.filter(id => id !== removed);
        localStorage.setItem(`chat.loadedSkills.${sessionId}`, JSON.stringify(next));
        return next;
      });
    }
    if (event.type === 'skill_loaded') {
      setLoadedSkills(items => {
        const next = [...new Set([...items, event.skill_id])];
        localStorage.setItem(`chat.loadedSkills.${sessionId}`, JSON.stringify(next));
        return next;
      });
    }
    if (event.type === 'await_approval' || event.type === 'await_input') {
      // A gate asks for permission; a question asks for information. Both stop
      // the run, so both surface above the composer.
      const kind: MessageApproval['kind'] = event.type === 'await_input' ? 'input' : 'approve';
      const rememberable = event.type === 'await_approval' && event.rememberable === true;
      const record: MessageApproval = { id: event.call_id, tool: event.tool, args: event.arguments, status: 'pending', kind, rememberable };
      assistant.approvals = [...(assistant.approvals || []).filter(item => item.id !== record.id), record];
      setApprovals(items => [...items, { sessionId, id: event.call_id, tool: event.tool, args: event.arguments, status: 'pending', kind, rememberable }]);
      setOpenedFiles(previous => previous?.sessionId === sessionId ? null : previous);
    }
    if (event.type === 'approval_resolved') {
      const status = (event.approved ? 'approved' : 'denied') as MessageApproval['status'];
      assistant.approvals = (assistant.approvals || []).map(item => item.id === event.call_id ? { ...item, status } : item);
      setApprovals(items => items.map(item => item.id === event.call_id ? { ...item, status } : item));
    }
    if (event.type === 'start') assistant.memoryMessages = event.memoryMessages
    if (event.type === 'memory') assistant.summarizedMessages = event.summarizedMessages
    if (event.type === 'context') setContextUsage({ sessionId, tokens: event.contextTokens, window: event.contextWindow })
    if (event.type === 'artifact') {
      assistant.artifacts = [...(assistant.artifacts || []).filter((file) => file.fileId !== event.artifact.fileId), event.artifact]
      setLiveFiles(previous => ({ ...previous, files: previous.files.filter(file => !event.artifact.toolCallId || file.toolCallId !== event.artifact.toolCallId) }));
      const followingDraft = (previous: { sessionId: string; tabs: AgentArtifact[]; activeId: string } | null) =>
        previous?.sessionId === sessionId
          ? previous.tabs.findIndex(file => file.toolCallId && file.toolCallId === event.artifact.toolCallId)
          : -1;
      setOpenedFiles(previous => {
        const draftTab = followingDraft(previous);
        // A draft still being written keeps rewriting its own tab. A brand new
        // file may open one only where the panel sits beside the chat; below
        // that width it would swap the view away from the reply being read.
        if (draftTab < 0 && !canAutoOpenPreview()) return previous;
        const base = previous?.sessionId === sessionId
          ? previous : { sessionId, tabs: [] as AgentArtifact[], activeId: '' };
        if (draftTab >= 0) {
          return { ...base, tabs: base.tabs.map((file, position) => position === draftTab ? event.artifact : file) };
        }
        const existing = base.tabs.findIndex(file => file.fileId === event.artifact.fileId);
        const tabs = existing >= 0
          ? base.tabs.map((file, position) => position === existing ? event.artifact : file)
          : [...base.tabs, event.artifact];
        return { sessionId, tabs, activeId: event.artifact.fileId };
      });
    }
    if (event.type === 'delta') assistant.content += event.text
    if (event.type === 'step') {
      const steps = assistant.agentSteps || []
      // A tool call arrives as an action step and its result reuses the same id
      // as an observation step. Keeping both rows is what makes the run read as
      // 思考 → 行动 → 观察; only replays of the very same phase are merged.
      const sameStep = (step: { id: string; phase: string }) => step.id === event.step.id && step.phase === event.step.phase;
      assistant.agentSteps = steps.some(sameStep)
        ? steps.map((step) => sameStep(step)
          ? { ...event.step, agentId: event.step.agentId || step.agentId, toolCallId: event.step.toolCallId || step.toolCallId }
          : step)
        : [...steps, { ...event.step, agentId: event.step.agentId || steps.find((step) => step.toolCallId === event.step.toolCallId)?.agentId }]
      // Nothing streams the action's own completion, so the observation closes it.
      if (event.step.phase === 'observation') {
        assistant.agentSteps = assistant.agentSteps.map((step) => step.phase === 'action'
          && step.status === 'running' && Boolean(event.step.toolCallId) && step.toolCallId === event.step.toolCallId
          ? { ...step, status: 'completed' } : step);
      }
    }
    if (event.type === 'done') {
      assistant.content = event.result.output
      if (event.result.steps.length) assistant.agentSteps = event.result.steps
      assistant.agentStatus = 'completed'
      assistant.artifacts = event.result.artifacts || assistant.artifacts
    }
    render()
  }

  const requestAgentReply = async (userMessage: Message, appendUser: boolean) => {
    setApprovals([]);
    const sessionId = getSelectId()
    if (!sessionId) return
    // A turn is run under an account, but the transcript that holds it is the
    // browser's and outlives the session. Write the account down while it is
    // still known: the page that comes back after a silent sign-out cannot read
    // it off the transcript, and the server answers `Session not found.` instead.
    // A visitor's turn is signed `GUEST_OWNER` for the same reason -- it is the
    // visitor's own conversation, not one an account left behind.
    rememberConversationOwner(sessionId, user
      ? { id: user.id, name: user.displayName || user.username }
      : { id: GUEST_OWNER })
    localStorage.setItem(`chat.sandbox.${sessionId}`, String(sandbox));
    localStorage.setItem(`chat.capabilities.${sessionId}`, JSON.stringify(capabilities));
    localStorage.setItem(`chat.agent.${sessionId}`, selectedAgentId);
    const turnId = ensureAgentTurnId(userMessage)
    userMessage = { ...userMessage, agentTurnId: turnId }
    startedTurnRef.current = true
    // Same reason as the completion door: the bubble is only stored when the
    // turn ends, so the turn itself has to be recorded before it starts.
    rememberPendingTurn(sessionId, turnId)
    const model = { id: selectedModelId, name: selectedModelName }
    setLiveFiles({ sessionId, files: [] });
    const requestController = new AbortController()
    controllerRef.current = requestController
    setIsLoading(true)
    let assistant: Message = {
      content: '', role: 'assistant', isBot: true, timestamp: new Date().toISOString(),
      isLoading: true, agentStatus: 'running', agentSteps: [], memoryMessages: 0, agentTurnId: turnId, artifacts: [],
    }
    if (appendUser) storageMessages(userMessage, model)
    dispatch({ type: 'addMessages', messages: appendUser ? [userMessage, assistant] : [assistant] })
    const render = () => {
      // Steps are replaced immutably per event, so the array reference can be shared
      // with the snapshot. Copying it here would force the trace to repaint every frame.
      streamPendingMessageRef.current = { ...assistant }
      scheduleStreamRender()
    }
    // Decided in `catch`, acted on in `finally`: a conversation that is not the
    // caller's is not a dead end for a visitor, and the move has to happen after
    // this attempt has finished writing to the old transcript.
    let moveToFreshConversation = false
    try {
      await streamAgents({ input: userMessage.content, model: selectedModelId, sessionId, turnId, sandbox,
        // With a stored agent the server takes model, tools and limits from that
        // definition; the request fields only matter for the built-in one.
        agentIds: selectedAgentId ? [selectedAgentId] : undefined,
        ...capabilities, fileIds: fileIds.length ? fileIds : undefined }, (event) => applyAgentEvent(sessionId, event, assistant, render), requestController.signal)
    } catch (error) {
      // A reload is not a failure. Reporting one here would write "network error"
      // into the transcript the next page restores, and that bubble would hide the
      // run it is supposed to rejoin.
      if (leavingRef.current) return
      const stopped = requestController.signal.aborted
      // The server does not have this conversation for the caller: the transcript
      // outlived the session that created it, so it is on screen while the server
      // refuses to continue it. "Session not found." is the server's sentence for
      // that, and it reads like a bug; the reader needs the way out instead.
      const lostSession = error instanceof ApiError && error.status === 404
      assistant.agentStatus = stopped ? 'cancelled' : 'failed'
      assistant.isError = !stopped
      assistant.content += `\n\n${stopped ? t('agent.stopped')
        : lostSession ? t('chat.sessionLost')
        : error instanceof Error ? error.message : t('error.agent')}`
      if (lostSession) {
        // Remember it without naming an account this page never knew, so the next
        // load says "not yours" instead of asking again and again.
        rememberConversationOwner(sessionId, { id: null })
        if (user) {
          // The budget was spent optimistically before the request went out; the
          // server refused it before charging, so the number on screen is wrong.
          void refresh()
        } else {
          // A visitor has no account to go back to and still owns trial turns:
          // the refusal cost nothing, so this turn continues in a conversation
          // the server will accept rather than behind a sign-in dialog.
          moveToFreshConversation = true
        }
      }
      // A refused run has no answer coming: without this, the next page sees a
      // failed tail, asks the server to rejoin, and the bus hands back the
      // session's *previous* run -- an old answer printed under the new question.
      if (lostSession) assistant.resumeFailed = true
      assistant.agentSteps = assistant.agentSteps?.map((step) => step.status === 'running' ? { ...step, status: stopped ? 'cancelled' : 'failed' } : step)
    } finally {
      const finishDraft = (file: AgentArtifact): AgentArtifact => file.draft && ['generating', 'saving'].includes(file.draft.status)
        ? { ...file, draft: { ...file.draft, status: requestController.signal.aborted ? 'cancelled' : 'failed' } } : file;
      setLiveFiles(previous => previous.sessionId === sessionId ? { ...previous, files: previous.files.map(finishDraft) } : previous);
      setOpenedFiles(previous => previous?.sessionId === sessionId
        ? { ...previous, tabs: previous.tabs.map(finishDraft) } : previous);
      assistant = { ...assistant, isLoading: false }
      assistant.approvals = assistant.approvals?.map(item => item.status === 'pending' ? { ...item, status: 'closed' } : item)
      setApprovals(items => items.map(item => item.status === 'pending' ? { ...item, status: 'closed' } : item));
      cancelStreamRender()
      streamPendingMessageRef.current = null
      // The turn was abandoned, not answered: leave the user message on its own so
      // the next page sees "no reply yet" and rejoins the run.
      if (!leavingRef.current) {
        dispatch({ type: 'addMessages', messages: assistant })
        storageMessages(assistant, model)
        // Answered or failed in full view: the next page has nothing to rejoin.
        forgetPendingTurn(sessionId)
        setIsLoading(false)
        dispatch({ type: 'getCovList' })
      }
      if (controllerRef.current === requestController) controllerRef.current = null
      if (moveToFreshConversation && !leavingRef.current && forkedTurnRef.current !== turnId) {
        forkedTurnRef.current = turnId
        // The question and its empty answer leave with the turn. Left behind,
        // they read as a question nobody will ever answer in a conversation this
        // browser cannot continue; carried over, they are simply this turn.
        dropLastTurn(sessionId)
        forgetPendingTurn(sessionId)
        // An empty conversation that exists only because of this refusal is not
        // worth a blank row in the sidebar.
        if (!getMessageByCovId(sessionId).curMessage?.data.length) storageMessagesDelete(sessionId)
        newChat({ id: selectedModelId, name: selectedModelName })
        localStorage.setItem('isNewCov', 'false')
        dispatch({ type: 'clearMessages' })
        dispatch({ type: 'getCovList' })
        startedTurnRef.current = false
        // A turn that never reached the server is not committed anywhere, so it
        // is sent under a fresh one: the old id belongs to the refused attempt.
        void requestAgentReply({ ...userMessage, agentTurnId: undefined }, true)
      }
    }
  }

  // A turn that outlived its page has to be asked for by name, not guessed from
  // the transcript. Two things can be true after a reload: the page died before
  // the answer was stored (transcript ends on the question), or the teardown
  // raced the storage write and left a failure bubble behind -- and a retry does
  // not store the question at all, so the transcript can end with an older
  // reply. The pending-turn record covers all three; the transcript tail only
  // decides whether the replayed bubble replaces one or sits beside it.
  const resumedSessionsRef = useRef('');
  const resumeMissedRun = async (sessionId: string, pending?: PendingTurn | null) => {
    if (resumedSessionsRef.current === sessionId) return
    resumedSessionsRef.current = sessionId
    const pendingTurnId = pending?.turnId
    const tail = messages[messages.length - 1]
    const tailIsAnswer = tail?.role === 'assistant' && !tail.isError && tail.agentStatus !== 'failed' && !tail.isLoading
    const tailIsThisTurn = Boolean(pendingTurnId) && tail?.role === 'assistant' && tail.agentTurnId === pendingTurnId
    const tailIsFailure = tail?.role === 'assistant' && (tail.isError || tail.agentStatus === 'failed')
    // The answer of this turn already landed (the page died between the last
    // frame and the storage write). Printing the replay would show it twice.
    if (tailIsAnswer && (tailIsThisTurn || (!pendingTurnId && !tail.agentTurnId))) {
      forgetPendingTurn(sessionId)
      return
    }
    // The bubble was written by a page that was being torn down: it holds a
    // half answer plus an error sentence. Replace it instead of stacking a
    // second reply under it -- but only once the server proves it has the turn,
    // so opening an old conversation never deletes what it shows.
    let dropTail = tailIsThisTurn || tailIsFailure
    const model = { id: selectedModelId, name: selectedModelName }
    const requestController = new AbortController()
    controllerRef.current = requestController
    // Held in an object because the frame callback owns the assignment: a plain
    // `let` read inside `finally` narrows to `null` and TypeScript stops helping.
    const draft: { message: Message | null } = { message: null }
    const render = () => {
      if (!draft.message) return
      streamPendingMessageRef.current = { ...draft.message }
      scheduleStreamRender()
    }
    // The bubble appears with the first frame: a session with nothing to replay
    // must not leave a spinner behind, and a 404 must stay silent.
    const openBubble = (event: AgentEvent): Message => {
      if (dropTail) {
        dropTail = false
        dispatch({ type: 'removeLastMessage' } as any)
        removeLastAssistantMessage()
      }
      const message: Message = {
        content: '', role: 'assistant', isBot: true, timestamp: new Date().toISOString(),
        isLoading: true, agentStatus: 'running', agentSteps: [], memoryMessages: 0,
        agentTurnId: event.type === 'start' ? event.turnId : pendingTurnId, artifacts: [],
      }
      draft.message = message
      setIsLoading(true)
      dispatch({ type: 'addMessages', messages: [message] })
      return message
    }
    try {
      const replayed = await resumeAgentStream(sessionId, 0, (event) => {
        applyAgentEvent(sessionId, event, draft.message ?? openBubble(event), render)
      }, requestController.signal, pendingTurnId)
      if (!replayed) {
        // Nothing in this process and nothing committed: the answer is gone, not
        // late. Saying so is the honest ending -- the alternative was a question
        // that hangs with no explanation and no way out, which reads as the app
        // being broken. The bubble carries the retry button.
        forgetPendingTurn(sessionId)
        if (pending && !leavingRef.current) {
          const lost: Message = {
            content: t('chat.resumeLost'), role: 'assistant', isBot: true,
            timestamp: new Date().toISOString(), isError: true, resumeFailed: true,
            agentStatus: 'failed', agentSteps: [], memoryMessages: 0,
            agentTurnId: pendingTurnId, artifacts: [],
          }
          dispatch({ type: 'addMessages', messages: [lost] })
          storageMessages(lost, model)
          dispatch({ type: 'getCovList' })
        }
      } else if (!draft.message) {
        // A replay that produced no frame has nothing to show; do not leave the
        // record behind for the next page to ask about forever.
        forgetPendingTurn(sessionId)
      }
    } catch (error) {
      // Reloading while the replay is running is the same lesson as above: the
      // document left, the run did not, and the page after this one asks again.
      if (leavingRef.current) return
      if (!draft.message) return
      const stopped = requestController.signal.aborted
      draft.message.agentStatus = stopped ? 'cancelled' : 'failed'
      draft.message.isError = !stopped
      if (!stopped) draft.message.content += `\n\n${error instanceof Error ? error.message : t('error.agent')}`
    } finally {
      cancelStreamRender()
      streamPendingMessageRef.current = null
      // A half-replayed answer must not become the stored transcript: the run may
      // still be emitting, and the next page has to know to rejoin it.
      if (!leavingRef.current && draft.message) {
        const finished: Message = { ...draft.message, isLoading: false }
        finished.approvals = finished.approvals?.map(item => item.status === 'pending' ? { ...item, status: 'closed' } : item)
        setApprovals(items => items.map(item => item.status === 'pending' ? { ...item, status: 'closed' } : item));
        dispatch({ type: 'addMessages', messages: finished })
        // Only a turn that reached `done` is an answer. A replay that stopped
        // early stays on screen but out of storage: the next page must ask
        // again rather than trust a truncated reply.
        if (finished.agentStatus === 'completed') {
          storageMessages(finished, model)
          forgetPendingTurn(sessionId)
        }
        setIsLoading(false)
        dispatch({ type: 'getCovList' })
      }
      if (controllerRef.current === requestController) controllerRef.current = null
    }
  }

  // Ask once per session per page: either a turn was recorded as in flight, or
  // the transcript ends in a state that cannot be a finished answer. A failed
  // bubble counts, because a teardown race writes one over a half answer.
  const resumeCheckedRef = useRef('');
  useEffect(() => {
    if (!activeSessionId || isLoading || !messages.length || startedTurnRef.current
      // The event log is owner-scoped on both doors: asking as somebody else only
      // earns a 404, and the page would then write "could not be rejoined" over a
      // run it was never allowed to see.
      || accountMissing || resumeCheckedRef.current === activeSessionId) return
    const last = messages[messages.length - 1]
    // A bubble that already says "this turn could not be rejoined" is an answer
    // about the past, not a reason to ask again on every load.
    const unfinished = (last.role === 'user' || Boolean(last.isError) || last.agentStatus === 'failed')
      && !last.resumeFailed
    const pending = readPendingTurn(activeSessionId)
    if (!pending && !unfinished) return
    resumeCheckedRef.current = activeSessionId
    void resumeMissedRun(activeSessionId, pending)
  }, [activeSessionId, messages, isLoading, accountMissing])

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!inputText.trim() || isLoading || isUploadingFile) return;
    // This conversation's turns belong to an account the page is not signed in
    // as. Sending anyway spends a turn -- a guest's, if that is what it is -- to
    // be told `Session not found.`, which is the server's sentence for a fact the
    // page already knows. The draft is kept; the dialog is what is missing.
    if (needsAccount) {
      askToSignIn('expired');
      return;
    }
    // The wall sits here, not at the front door: by now the visitor has seen the
    // product, so an account is the thing that buys them the next turn. Nothing
    // is cleared on the way out -- the draft survives the dialog.
    if (status !== 'ready' && (!guest.allowed || guest.turnsLeft <= 0)) {
      askToSignIn(guest.allowed ? 'turn_limit' : 'required');
      return;
    }
    if (status !== 'ready') spendTurn();
    // TODO 增加message id取代key
    const newMessage: Message = {
      content: inputText,
      role: 'user',
      timestamp: new Date().toISOString(),
      isBot: false,
      attachments: uploadedFiles.length > 0
        ? uploadedFiles.map((file) => ({
          fileId: file.serverFileId,
          providerFileId: file.providerFileId,
          url: file.url,
          name: file.name,
          mimeType: file.mimeType,
          size: file.size
        }))
        : undefined,
      attachmentRequestType: (() => {
        const firstUploadedFile = uploadedFiles[0]
        if (!firstUploadedFile) return undefined
        if (supportsImageUnderstanding && firstUploadedFile.url && firstUploadedFile.mimeType?.startsWith('image/')) {
          return 'image_url'
        }
        if (firstUploadedFile.serverFileId) {
          return 'file_id'
        }
        return undefined
      })()
    };

    if (messages.length === 0) {
      const currentId = getSelectId();
      const current = currentId ? getMessageByCovId(currentId).curMessage : null;
      if (!current || current.data.length || localStorage.getItem('isNewCov') === 'true') {
        newChat({ id: selectedModelId, name: selectedModelName })
      }
    }
    localStorage.setItem('isNewCov', 'false')
    setInputText('');
    scrollToBottom('auto');

    if (isImageModel || (isAgentMode && selectedModel?.supportsTools !== false)) {
      await requestAgentReply(newMessage, true)
      return
    }
    await requestAssistantReply(newMessage, true, messages)
  };

  const handleRetryLastAnswer = async () => {
    if (isLoading || messages.length < 2) return
    // Same reason as a new message: a retry is a turn, and this conversation
    // cannot buy one until the account that owns it is back.
    if (needsAccount) {
      askToSignIn('expired')
      return
    }
    const lastMessage = messages[messages.length - 1]
    const lastUserMessage = messages[messages.length - 2]

    if (!lastMessage?.isBot || lastMessage.isLoading || !lastUserMessage || lastUserMessage.isBot) {
      return
    }

    dispatch({
      type: 'removeLastMessage'
    } as any)
    removeLastAssistantMessage()
    setIsShowShare(false)
    setShareTargetElement(null)
    localStorage.setItem('isNewCov', 'false')

    // A retry is a new attempt, so it needs a new turn: the stored one was
    // committed by the run that failed, and the server refuses to run it twice
    // ("This turn is already committed"), which looked like the retry being broken.
    if (lastMessage.agentStatus) await requestAgentReply({ ...lastUserMessage, agentTurnId: undefined }, false)
    else await requestAssistantReply(lastUserMessage, false, messages.slice(0, -2))
  }

  // Keep the callback identity stable so memoised history messages are not re-rendered while streaming.
  const retryHandlerRef = useRef(handleRetryLastAnswer)
  useEffect(() => { retryHandlerRef.current = handleRetryLastAnswer })
  const onRetryLastAnswer = useCallback(() => { retryHandlerRef.current() }, [])

  const onStopSSE = () => {
    const sessionId = getSelectId();
    // Cancel the run server-side too: aborting the fetch only stops this tab from
    // reading the stream, leaving the loop to keep spending tokens and holding a
    // sandbox lease until the 900s run timeout.
    if (sessionId) void stopSession(sessionId).catch(() => undefined);
    controllerRef.current?.abort();
  }

  const selectAgent = (id: string) => {
    if (id === selectedAgentId) return
    setSelectedAgentId(id)
    localStorage.setItem(AGENT_STORAGE_KEY, id)
    // A definition carries its own prompt and tools, so the plain completion path
    // would ignore it entirely: choosing an agent means running that agent.
    if (id && !isAgentMode) {
      setIsAgentMode(true)
      localStorage.setItem('chat.agentMode', 'true')
    }
  }

  const onSelectModel = (modelId: string) => {
    if (isLoading || isModelsLoading || modelId === selectedModelId) return
    const targetModel = models.find((model) => model.id === modelId)
    if (!targetModel || !targetModel.enabled) return

    setSelectedModelId(modelId)
    localStorage.setItem(MODEL_STORAGE_KEY, modelId)
    localStorage.setItem('isNewCov', 'true')
    dispatch({
      type: 'clearMessages'
    } as any)
    setInputText('')
    setIsShowShare(false)
    setShareTargetElement(null)
  }


  return (
    <>
      <div className={`chat-container${previewArtifact ? ' chat-container--preview' : ''}`}>
        <Sidebar
          isLoading={isLoading}
          account={user
            ? { name: user.displayName || user.username, email: user.email,
                onSignOut: () => { void signOut() } }
            : { turnsLeft: guest.allowed ? guest.turnsLeft : undefined,
                onSignIn: () => askToSignIn('sign_in') }}
        />
        <div className="chat-workspace">
          {isBackendUnavailable && <div className="backend-banner" role="status">{t('chat.serverBusy')}</div>}
          <ChatHeaderOperate
            isShowShare={isShowShare}
            onCancelShare={setIsShowShare}
            models={models}
            selectedModelId={selectedModel?.id || selectedModelId}
            isModelLoading={isModelsLoading || isLoading}
            onSelectModel={onSelectModel}
            agentSelector={<AgentPicker agents={availableAgents} value={selectedAgentId}
              onChange={selectAgent} disabled={isLoading} locked={messages.length > 0} />}
            modelLocked={Boolean(selectedAgentId)}
          />
          {SHOW_SANDBOX_AND_SKILLS_UI && isAgentMode && <label className="sandbox-control"><input type="checkbox" checked={sandbox} disabled={isLoading || messages.length > 0 || capabilities.skills.length > 0} onChange={event => setSandbox(event.target.checked)} />{t('approval.sandbox')}</label>}
          {SHOW_SANDBOX_AND_SKILLS_UI && isAgentMode && <CapabilitiesPanel value={capabilities} onChange={selectCapabilities} disabled={isLoading} sandbox={sandbox} onPrepareSandbox={prepareSkillSession} loadedSkills={loadedSkills} catalogVersion={skillCatalogVersion} />}
          <Dialog isOpen={pendingSkillSession !== null} onClose={() => setPendingSkillSession(null)}
            title={t('cap.newSessionTitle')} type="confirm" confirmText={t('cap.newSessionConfirm')}
            onConfirm={confirmSkillSession}>
            <p>{t('cap.newSessionBody')}</p>
          </Dialog>
          <div className={`chat-panels${isChatView ? ' is-chat-view' : ''}`} ref={panelsRef}>
            {previewTabs && previewArtifact && <PreviewTabBar className="preview-tabbar--narrow"
              tabs={previewTabs.tabs} activeId={previewTabs.activeId} available={previewArtifacts}
              showChat chatActive={isChatView} onShowChat={() => setIsChatView(true)}
              onSelect={selectPreviewTab} onCloseTab={closePreviewTab} onOpenFile={openPreview} />}
            <div className='messages-content'>
              <div className='messages-scollWrap' ref={messagesRef}>
                {isWelcomeConversation ? (
                  <div className="new-conversation-panel">
                    <div className="new-conversation-heading"><WelcomeMascot /><h1 className="new-conversation-title">{APP_NAME}</h1></div>
                    <p className="new-conversation-subtitle">{t('chat.subtitle')}</p>
                    <ChatInputControl
                      variant="welcome"
                      inputText={inputText}
                      isLoading={isLoading}
                      contextTokens={activeContextUsage?.tokens}
                      contextWindow={activeContextUsage?.window}
                      supportsFileUpload={modelReadsFiles}
                      requiresSignIn={!user}
                      onRequestSignIn={() => askToSignIn('sign_in')}
                      fileAccept={UPLOAD_ACCEPT}
                      imageOnlyUpload={false}
                      imageAccept={selectedModel?.imageAccept}
                      supportsThinking={modelSupportsThinking && !(isAgentMode && selectedModel?.supportsTools !== false)}
                      isThinkingEnabled={isThinkingEnabled}
                      uploadedFiles={uploadedFiles}
                      isUploadingFile={isUploadingFile}
                      onUploadFile={attachFile}
                      onRemoveUploadedFile={onRemoveUploadedFile}
                      onToggleThinking={onToggleThinking}
                      isAgentMode={isAgentMode && selectedModel?.supportsTools !== false}
                      onCreateImage={isImageModel ? () => { if (!inputText.trim()) setInputText(t('input.imagePrompt')); } : undefined}
                      onToggleAgentMode={isImageModel || selectedModel?.supportsTools === false ? undefined : () => { const next = !isAgentMode; setIsAgentMode(next); localStorage.setItem('chat.agentMode', String(next)); }}
                      onInputChange={handleInputChange}
                      onSubmit={handleSubmit}
                      onStopSSE={onStopSSE}
                      {...skillProps}
                    />
                  </div>
                ) : (
                  <div className="messages-wrap">
                    {messages.map((msg: Message, index: number) => (
                      <MessageItem
                        msg={msg}
                        key={index}
                        botName={botName}
                        setIsShowShare={setIsShowShare}
                        setShareTarget={setShareTargetElement}
                        canRetry={msg.isBot && !msg.isLoading && index === messages.length - 1 && !isLoading}
                        onRetry={onRetryLastAnswer}
                        onPreviewArtifact={openPreview}
                      />
                    ))}
                    {showTypingIndicator && (
                      <div className="typing-indicator">
                        <div className="dot"></div>
                        <div className="dot"></div>
                        <div className="dot"></div>
                      </div>
                    )}
                    <div ref={messagesEndRef} />
                  </div>
                )}
              </div>

              {
                isShowShare && <Share targetElement={shareTargetElement} setIsShowShare={setIsShowShare}/>
              }

              {/* The transcript is not the account's: say it once, above the box,
                  instead of letting the next attempt answer “Session not found.”
                  A visitor is told the same thing, but without the promise that
                  signing in is required -- their next question simply continues
                  in a conversation of its own. */}
              {!isWelcomeConversation && accountMissing && (
                <div className="session-banner" role="status">
                  <span>{!user ? t('chat.sessionGuestNotice')
                    : conversationOwner?.id
                      ? t('chat.sessionOtherAccount', { name: conversationOwner.name || conversationOwner.id })
                      : t('chat.sessionSignedOut')}</span>
                  <button type="button" className="session-banner-action"
                    onClick={() => askToSignIn('expired')}>{t('auth.signInAction')}</button>
                </div>
              )}

              {!isWelcomeConversation && (
                <div className="chat-composer" ref={composerRef}>
                  {pendingApproval && <div className="approval-inline">
                    <ApprovalCard key={pendingApproval.id} approval={pendingApproval} onStop={onStopSSE}
                      pendingCount={pendingApprovals.length} autoFocus />
                  </div>}
                  <ChatInputControl
                  inputText={inputText}
                  isLoading={isLoading}
                  contextTokens={activeContextUsage?.tokens}
                  contextWindow={activeContextUsage?.window}
                  supportsFileUpload={modelReadsFiles}
                  requiresSignIn={!user}
                  onRequestSignIn={() => askToSignIn('sign_in')}
                  fileAccept={UPLOAD_ACCEPT}
                  imageOnlyUpload={false}
                  imageAccept={selectedModel?.imageAccept}
                  supportsThinking={modelSupportsThinking && !(isAgentMode && selectedModel?.supportsTools !== false)}
                  isThinkingEnabled={isThinkingEnabled}
                  uploadedFiles={uploadedFiles}
                  isUploadingFile={isUploadingFile}
                  onUploadFile={attachFile}
                  onRemoveUploadedFile={onRemoveUploadedFile}
                  onToggleThinking={onToggleThinking}
                  isAgentMode={isAgentMode && selectedModel?.supportsTools !== false}
                  onCreateImage={isImageModel ? () => { if (!inputText.trim()) setInputText(t('input.imagePrompt')); } : undefined}
                  onToggleAgentMode={isImageModel || selectedModel?.supportsTools === false ? undefined : () => { const next = !isAgentMode; setIsAgentMode(next); localStorage.setItem('chat.agentMode', String(next)); }}
                  onInputChange={handleInputChange}
                  onSubmit={handleSubmit}
                  onStopSSE={onStopSSE}
                  {...skillProps}
                />
                </div>
              )}

              {!isWelcomeConversation && !pendingApproval && isShowScrollBtn &&
                <div className="chatScrollBottom" onClick={() => scrollToBottom('smooth')}>
                  <ArrowDownIcon className="chatScrollBottomIcon" />
                </div>}
            </div>
            {previewArtifact && <div {...splitterProps} />}
            {previewArtifact && <ArtifactPreviewPanel key={previewArtifact.fileId} artifact={previewArtifact}
              tabs={previewTabs?.tabs || [previewArtifact]} available={previewArtifacts}
              onSelect={selectPreviewTab} onCloseTab={closePreviewTab} onOpenFile={openPreview}
              onClose={() => setOpenedFiles(null)} />}
          </div>
        </div>
      </div>
    </>
  );
};

export default ChatAI;

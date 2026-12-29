import type { AgentArtifact, AgentStep } from '@/features/agents/types'
import { v4 as uuidv4 } from 'uuid'
import { mergeArrays } from '@/shared/utils'

// 类型定义
export interface MessageAttachment {
    fileId?: string;
    providerFileId?: string;
    url?: string;
    name: string;
    mimeType?: string;
    size?: number;
}

export interface MessageApproval {
    id: string;
    tool: string;
    args: Record<string, unknown>;
    status: 'pending' | 'approved' | 'denied' | 'closed';
    // "approve" gates an action; "input" collects information the model asked for.
    kind?: 'approve' | 'input';
    // The gate offers "allow this tool for the rest of the conversation"; the
    // server decides which tools qualify, so the client only renders the offer.
    rememberable?: boolean;
}

export interface Message {
    artifacts?: AgentArtifact[];
    approvals?: MessageApproval[];
    agentTurnId?: string;
    summarizedMessages?: number;
    agentSteps?: AgentStep[];
    agentStatus?: 'running' | 'completed' | 'failed' | 'cancelled';
    memoryMessages?: number;
    content: string;
    role: 'user' | 'assistant';
    timestamp?: string;
    reasoning_content?: string;
    reasoningPending?: boolean;
    reasoningDurationMs?: number;
    reasoningInterrupted?: boolean;
    isBot?: boolean;
    isError?: boolean;
    // The rejoin asked the server for this turn and the server had neither a
    // live run nor a committed answer. The bubble says so; it must not make
    // every later page ask again for something that is gone.
    resumeFailed?: boolean;
    isLoading?: boolean;
    usage?: {
        prompt_tokens: number;
        completion_tokens: number;
    };
    attachments?: MessageAttachment[];
    attachmentRequestType?: 'image_url' | 'file_id';
}

export interface Conversation {
    covId: string;
    data: Message[];
    covTitle?: string;
    isTop?: boolean;
    modelId?: string;
    modelName?: string;
}

export interface ConversationModel {
    id: string;
    name?: string;
}

export interface CovIdListItem {
    id: string;
    title: string;
    isTop: boolean;
    createTime?: string;
    latestTime?: string;
    messageLen: number;
}

// 获取本地chat数据
export const getLoclMessages = (): Conversation[] => {
    const messages = localStorage.getItem('messages');
    return messages ? JSON.parse(messages) : [];
}

// 页面刷新 读取存储的已经选择的covId 获取消息列表
// 页面退出，清除缓存covId
// 待定 ** 默认获取会话列表中的最新一条数据进行展示 **
export const getLastMessages = (): Message[] => {
    let localMessages = getLoclMessages()
    if (localMessages.length === 0 || localStorage.getItem('isNewCov') === 'true') {
        return []
    }
    const currentSelectId = getSelectId()
    if (currentSelectId) {
        let selectMessages = getMessageByCovId(currentSelectId).curMessage
        return selectMessages?.data || []
    } else {
        return []
        // const newMessage = localMessages[localMessages.length - 1]
        // selectCovId = newMessage.covId
        // return newMessage.data
    }
}

//数据结构
// messages: [
//   {covId: 'uuid', data: [content: '']},
//   {covId: 'uuid', data: [content: '']},
// ]

// 存储新消息
export const storageMessages = (newMessage: Message, model?: ConversationModel): void => {
    let localMessages = getLoclMessages()
    const currentSelectId = localStorage.getItem('selectCovId')
    if (!currentSelectId) return
    
    const result = getMessageByCovId(currentSelectId)
    const curMessageIndx = result.curMessageIndx
    const currentConversation = localMessages[curMessageIndx]
    const curMessage = currentConversation?.data
    if (currentConversation && curMessage) {
        if (model?.id) {
            currentConversation.modelId = model.id
            currentConversation.modelName = model.name || model.id
        }
        curMessage.push(newMessage)
        localStorage.setItem('messages', JSON.stringify(localMessages));
    }
}

// Persist the turn ID before a request so a refresh or retry uses the same identity.
export const ensureAgentTurnId = (message: Message): string => {
    if (message.agentTurnId) return message.agentTurnId
    const turnId = uuidv4()
    const conversations = getLoclMessages()
    const conversation = conversations.find((item) => item.covId === getSelectId())
    const users = conversation?.data.filter((item) => item.role === 'user') || []
    const lastUser = users[users.length - 1]
    if (lastUser && lastUser.content === message.content && lastUser.timestamp === message.timestamp) {
        lastUser.agentTurnId = turnId
        localStorage.setItem('messages', JSON.stringify(conversations))
    }
    return turnId
}

// A turn this page is waiting on. The assistant bubble only reaches storage when
// the turn ends, so a page killed mid-answer leaves no record of the question it
// was answering -- the transcript can even end with an older reply, or with a
// failure bubble written by a teardown race. Writing the turn down when it
// starts is the honest record: whichever page comes back reads it and asks the
// server for the rest, whatever the transcript happens to end with.
export interface PendingTurn {
    turnId?: string;
    startedAt: number;
}

// Longer than the 900s a run may live, short enough that a tab abandoned
// yesterday does not make today's page replay an answer it already has.
const PENDING_TURN_TTL = 20 * 60 * 1000

export const rememberPendingTurn = (sessionId: string, turnId?: string): void => {
    if (!sessionId) return
    localStorage.setItem(`chat.pendingTurn.${sessionId}`,
        JSON.stringify({ turnId, startedAt: Date.now() }))
}

export const readPendingTurn = (sessionId: string): PendingTurn | null => {
    if (!sessionId) return null
    const key = `chat.pendingTurn.${sessionId}`
    try {
        const stored = JSON.parse(localStorage.getItem(key) || 'null') as PendingTurn | null
        if (!stored || typeof stored.startedAt !== 'number'
            || Date.now() - stored.startedAt > PENDING_TURN_TTL) {
            localStorage.removeItem(key)
            return null
        }
        return stored
    } catch {
        localStorage.removeItem(key)
        return null
    }
}

export const forgetPendingTurn = (sessionId: string): void => {
    if (sessionId) localStorage.removeItem(`chat.pendingTurn.${sessionId}`)
}

// Which account a conversation belongs to. The transcript is the browser's, but
// the turns it holds are owned by whoever ran them: after a silent sign-out the
// page still shows the conversation, and the next message comes back as
// `Session not found.` Recording the owner when a turn is sent is what lets the
// page ask for the account instead of letting the reader type into a
// conversation the server will refuse.
export interface ConversationOwner {
    /** The account id, or null for "an account, but this page never learned which". */
    id: string | null;
    name?: string;
}

/**
 * The owner of a conversation a visitor started. Such a transcript has no
 * account behind it: the turns were paid for out of the trial budget, and the
 * server files them under the visitor's cookie. It is written down so a page
 * can tell a visitor's own conversation from one an account left behind.
 */
export const GUEST_OWNER = 'guest'

const ownerKey = (sessionId: string) => `chat.owner.${sessionId}`

export const rememberConversationOwner = (sessionId: string, owner: ConversationOwner): void => {
    if (!sessionId) return
    localStorage.setItem(ownerKey(sessionId), JSON.stringify(owner))
}

export const readConversationOwner = (sessionId: string): ConversationOwner | null => {
    if (!sessionId) return null
    try {
        const stored = JSON.parse(localStorage.getItem(ownerKey(sessionId)) || 'null')
        if (!stored || typeof stored !== 'object') return null
        return {
            id: typeof stored.id === 'string' ? stored.id : null,
            name: typeof stored.name === 'string' ? stored.name : undefined,
        }
    } catch {
        return null
    }
}

export const forgetConversationOwner = (sessionId: string): void => {
    if (sessionId) localStorage.removeItem(ownerKey(sessionId))
}

// 删除当前会话最后一条AI消息（用于重试）
export const removeLastAssistantMessage = (): Message | null => {
    let localMessages = getLoclMessages()
    const currentSelectId = getSelectId()
    if (!currentSelectId) return null

    const result = getMessageByCovId(currentSelectId)
    const curMessageIndx = result.curMessageIndx
    const curMessage = localMessages[curMessageIndx]?.data

    if (!curMessage || curMessage.length === 0) return null
    const lastMessage = curMessage[curMessage.length - 1]
    if (lastMessage?.role !== 'assistant') return null

    const removed = curMessage.pop() || null
    localStorage.setItem('messages', JSON.stringify(localMessages))
    return removed
}

/**
 * Remove the question and the empty answer under it from a conversation.
 *
 * A turn the server refused otherwise stays on screen as a question nobody will
 * ever answer. The page moves that work to a conversation that can run it, so
 * the pair is taken out of the one it came from instead of being left behind as
 * a dead end.
 */
export const dropLastTurn = (sessionId: string): void => {
    if (!sessionId) return
    const localMessages = getLoclMessages()
    const index = localMessages.findIndex((item: Conversation) => item.covId === sessionId)
    if (index < 0) return
    const data = localMessages[index].data
    if (data[data.length - 1]?.role === 'assistant') data.pop()
    if (data[data.length - 1]?.role === 'user') data.pop()
    localStorage.setItem('messages', JSON.stringify(localMessages))
}

// 获取会话列表或者导入后的会话格式化返回， 
export const getCovIdList = (importMessages?: Conversation[]): CovIdListItem[] => {
    let localMessages = importMessages ? importMessages : getLoclMessages()
    const covIdList: CovIdListItem[] = []
    // 默认新开会话title取第一条提问的title， 修改title后则取修改后的title
    localMessages.forEach((item: Conversation) => {
        covIdList.push({
            id: item.covId,
            title: item.covTitle ? item.covTitle : item.data[0]?.content || '',
            isTop: item.isTop || false,
            createTime: item.data[0]?.timestamp,
            latestTime: item.data[item.data.length - 1]?.role === 'user' ? item.data[item.data.length - 1].timestamp : item.data[item.data.length - 2]?.timestamp,
            messageLen: item.data.length 
        })
    });
    return covIdList
}

// 根据covId获取指定的消息列表
export const getMessageByCovId = (covId: string) => {
    let localMessages = getLoclMessages()
    const res = {
        curMessage: {} as Conversation | null,
        curMessageIndx: -1
    }
    for (let i = 0; i < localMessages.length; i++) {
        if (localMessages[i].covId === covId) {
            res.curMessage = localMessages[i]
            res.curMessageIndx = i
            break
        }
    }
    return res
}

// 第一次请求chat,初始化会话,并选中新的会话,
// 如果有置顶会话，则新开对话需要在置顶会话之后
export const newChat = (model?: ConversationModel) => {
    let localMessages = getLoclMessages()
    const newCovId = uuidv4()
    const newItem: Conversation = {
        covId: newCovId,
        data: [],
        isTop: false
    }
    if (model?.id) {
        newItem.modelId = model.id
        newItem.modelName = model.name || model.id
    }
    
    // 检查是否有置顶会话
    const hasPinned = localMessages.some(item => item.isTop)
    
    if (hasPinned) {
        // 找到置顶会话的位置，在其后面添加新会话
        const pinnedIndex = localMessages.findIndex(item => item.isTop)
        localMessages.splice(pinnedIndex + 1, 0, newItem)
    } else {
        // 没有置顶会话，添加到末尾
        localMessages.push(newItem)
    }

    localStorage.setItem('messages', JSON.stringify(localMessages));
    storageSelectId(newCovId)
}

// 存储当前的会话id
export const storageSelectId = (id: string): void => {
    localStorage.setItem('selectCovId', id)
}

// 获取当前会话的id
export const getSelectId = (): string | null => {
    return localStorage.getItem('selectCovId')
}

// 存储修改title后的messages
export const storageMessagesTit = (index: number, newTitle: string): void => {
    let localMessages = getLoclMessages()
    localMessages[index].covTitle = newTitle
    localStorage.setItem('messages', JSON.stringify(localMessages));
}

// 存储置顶取消置顶后的messages
export const storageMessagesTop = (id: string): void => {
    let localMessages = getLoclMessages()
    const target = localMessages.find(item => item.covId === id)
    if (!target) return
    if (target.isTop) {
        target.isTop = false
        localStorage.setItem('messages', JSON.stringify(localMessages))
        return
    }
    let newList: Conversation[] = []
    let targetConversation: Conversation | null = null
    
    // 找到目标会话并设置所有会话为非置顶
    for (let i = 0; i < localMessages.length; i++) {
        if (localMessages[i].covId === id) {
            targetConversation = {
                ...localMessages[i],
                isTop: true
            }
        } else {
            localMessages[i].isTop = false
        }
    }
    
    // 将置顶会话放在最前面
    if (targetConversation) {
        newList.push(targetConversation)
    }
    
    // 添加其他非置顶会话
    for (let i = 0; i < localMessages.length; i++) {
        if (localMessages[i].covId !== id) {
            newList.push(localMessages[i])
        }
    }
    
    localStorage.setItem('messages', JSON.stringify(newList));
}

// 删除某个会话
export const storageMessagesDelete = (id: string): void => {
    let localMessages = getLoclMessages()
    let newList: Conversation[] = []
    localMessages.map(item => {
        if (item.covId !== id) {
            newList.push(item)
        }
    })
    // 如果删除的是当前选中的会话id，需要清空选中的会话id
    if (id === getSelectId()) {
        localStorage.removeItem('selectCovId')
    }
    // The owner record is part of the conversation: keeping it would outlive the
    // transcript it describes, and a later conversation that reuses the id would
    // inherit an owner it never had.
    forgetConversationOwner(id)
    localStorage.setItem('messages', JSON.stringify(newList));
}

// 导入数据存储
export const storageImportMessages = (newMessages: Conversation[]): Conversation[] => {
    // 相同id的覆盖处理
    let localMessages = getLoclMessages()
    const result = mergeArrays(localMessages, newMessages)
    localStorage.setItem('messages', JSON.stringify(result));
    return result
} 

// 删除全部数据
export const delAllMessages = ()=> {
    localStorage.removeItem('selectCovId')
    localStorage.removeItem('messages')
}

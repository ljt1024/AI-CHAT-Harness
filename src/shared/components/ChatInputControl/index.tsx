import React, { useEffect, useRef, useState } from 'react';
import { useLanguage } from '@/app/providers/LanguageContext';
import { useMessagePop } from '@/shared/components/MessagePop';
import type { SkillOption } from '@/shared/types/skill';
import './index.css';

const CONTEXT_RING_LENGTH = 2 * Math.PI * 7.5;

/** Tokens are estimates, so thousands are enough precision — and both sides of the
 *  ratio must use the same unit or the hint reads like a mismatch. */
const formatContextTokens = (value: number, reference: number) => {
  if (reference < 10000) return String(value);
  const thousands = value / 1000;
  return `${thousands >= 10 ? Math.round(thousands) : thousands.toFixed(1)}k`;
};

export interface UploadedFileItem {
  fileId: string;
  serverFileId?: string;
    providerFileId?: string;
  url?: string;
  name: string;
  mimeType?: string;
  size?: number;
}

interface ChatInputControlProps {
  inputText: string;
  isLoading: boolean;
  /** Token estimate for the live transcript, published by the runtime. */
  contextTokens?: number;
  /** Window the runtime compacts against; absent when the backend never reported it. */
  contextWindow?: number;
  onInputChange: (value: string) => void;
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
  onStopSSE: () => void;
  supportsFileUpload?: boolean;
  /** The model could read a file, but this reader has to sign in before uploading one. */
  requiresSignIn?: boolean;
  onRequestSignIn?: () => void;
  imageOnlyUpload?: boolean;
  imageAccept?: string;
  /** Extensions the workspace accepts when the file is data, not an image. */
  fileAccept?: string;
  supportsThinking?: boolean;
  isThinkingEnabled?: boolean;
  uploadedFiles?: UploadedFileItem[];
  isUploadingFile?: boolean;
  onUploadFile?: (file: File) => void;
  onRemoveUploadedFile?: (uploadedFileId: string) => void;
  onToggleThinking?: () => void;
  isAgentMode?: boolean;
  onToggleAgentMode?: () => void;
  onCreateImage?: () => void;
  /** Skills a signed-in account may attach to this run; empty hides the `/` menu. */
  skillOptions?: SkillOption[];
  /** Signed out: `/` offers a sign-in door instead of listing nothing. */
  skillMenuLocked?: boolean;
  /** Skills already attached to the next run, shown as chips above the textarea. */
  selectedSkills?: string[];
  onSelectSkill?: (id: string) => void;
  onRemoveSkill?: (id: string) => void;
  variant?: 'bottom' | 'welcome';
}

const ChatInputControl: React.FC<ChatInputControlProps> = ({
  inputText,
  isLoading,
  contextTokens,
  contextWindow,
  onInputChange,
  onSubmit,
  onStopSSE,
  supportsFileUpload = false,
  requiresSignIn = false,
  onRequestSignIn,
  imageOnlyUpload = false,
  imageAccept,
  fileAccept,
  supportsThinking = false,
  isThinkingEnabled = false,
  uploadedFiles = [],
  isUploadingFile = false,
  onUploadFile,
  onRemoveUploadedFile,
  onToggleThinking,
  variant = 'bottom', isAgentMode = false, onToggleAgentMode, onCreateImage,
  skillOptions = [], skillMenuLocked = false, selectedSkills = [], onSelectSkill, onRemoveSkill
}) => {
  const hasInput = inputText.trim().length > 0
  const formRef = useRef<HTMLFormElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const { t } = useLanguage()
  const messagePop = useMessagePop()

  // "/" opens the skill list, but only as the first character of a word: an
  // address or a path in the middle of a sentence must stay text. Everything the
  // menu does is derived from the text, so there is no open/closed state to get
  // out of sync — the token disappearing is what closes it.
  const slash = /(^|\s)\/([^\s/]*)$/.exec(inputText)
  const slashQuery = slash ? slash[2] : null
  const slashStart = slash ? inputText.length - slash[2].length - 1 : -1
  // Escape closes the menu for this exact token; typing anything else reopens it.
  const [dismissedFor, setDismissedFor] = useState('')
  const tokenKey = slashQuery === null ? '' : `${slashStart}:${slashQuery}`
  const [active, setActive] = useState(0)
  // A signed-out reader gets one row that explains the door and opens it. The
  // alternative -- no menu at all -- makes the slash look broken, and a list of
  // skills that cannot be picked would misreport why.
  const locked = skillMenuLocked && !skillOptions.length
  const canPick = !isLoading && (skillOptions.length
    ? Boolean(onSelectSkill) : locked && Boolean(onRequestSignIn))
  const matches = slashQuery === null || locked ? [] : skillOptions.filter(skill => {
    const query = slashQuery.toLowerCase()
    return !query || skill.name.toLowerCase().includes(query)
      || (skill.summary || '').toLowerCase().includes(query)
      || skill.id.toLowerCase().includes(query)
  }).slice(0, 6)
  const menuOpen = canPick && slashQuery !== null && dismissedFor !== tokenKey
  useEffect(() => { setActive(0) }, [tokenKey])

  // The list is capped at 40vh and scrolls, so arrow keys can walk the highlight
  // below the fold; without this the selection would move invisibly.
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const menu = menuRef.current
    const item = menu?.querySelector<HTMLElement>('.skill-menu-item[aria-selected="true"]')
    if (!menu || !item) return
    const top = item.offsetTop
    const bottom = top + item.offsetHeight
    if (top < menu.scrollTop) menu.scrollTop = top - 6
    else if (bottom > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = bottom - menu.clientHeight + 6
    }
  }, [active, menuOpen, matches.length])

  const skillName = (id: string) => skillOptions.find(skill => skill.id === id)?.name
    || id.replace(/-[0-9a-f]{12}$/, '')
  const pickSkill = (skill: SkillOption) => {
    // Remove the "/query" token the menu was opened for, so the textarea keeps
    // only the question and the skill rides along as a chip instead. The token is
    // anchored at the end, so nothing can follow it.
    onInputChange(inputText.slice(0, slashStart).trimEnd())
    onSelectSkill?.(skill.id)
    setDismissedFor('')
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const isImageFile = (file: File) => {
    if (file.type.startsWith('image/')) return true
    return /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif|tiff?)$/i.test(file.name)
  }

  const onClickUpload = () => {
    if (!supportsFileUpload || isLoading || isUploadingFile) return
    // A visitor taps the paperclip and gets the sign-in panel, not a file picker
    // whose upload the server would refuse with a 401.
    if (requiresSignIn) {
      onRequestSignIn?.()
      return
    }
    fileInputRef.current?.click()
  }

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file && imageOnlyUpload && !isImageFile(file)) {
      messagePop.error(t('input.onlyImageError'))
      e.target.value = ''
      return
    }
    if (file && onUploadFile) {
      onUploadFile(file)
    }
    e.target.value = ''
  }

  const onTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvent = e.nativeEvent as KeyboardEvent
    if (menuOpen) {
      if (locked) {
        if (e.key === 'Escape') { e.preventDefault(); setDismissedFor(tokenKey); return }
        // Nothing to move between, and Enter must open the door rather than send
        // a message containing the half-typed slash.
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); return }
        if ((e.key === 'Enter' || e.key === 'Tab') && !nativeEvent.isComposing) {
          e.preventDefault()
          onRequestSignIn?.()
          setDismissedFor(tokenKey)
          return
        }
      }
      if (e.key === 'ArrowDown' && matches.length) {
        e.preventDefault()
        setActive(index => (index + 1) % matches.length)
        return
      }
      if (e.key === 'ArrowUp' && matches.length) {
        e.preventDefault()
        setActive(index => (index - 1 + matches.length) % matches.length)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissedFor(tokenKey)
        return
      }
      // Enter is the send key, so an open menu has to claim it first: picking a
      // skill is the more specific intent while the list is on screen.
      if ((e.key === 'Enter' || e.key === 'Tab') && matches.length && !nativeEvent.isComposing) {
        e.preventDefault()
        pickSkill(matches[Math.min(active, matches.length - 1)])
        return
      }
    }
    if (e.key !== 'Enter' || e.shiftKey || nativeEvent.isComposing) return
    e.preventDefault()
    formRef.current?.requestSubmit()
  }

  // The runtime compacts once the live transcript passes 70% of the window, so
  // that is where the gauge stops informing and starts warning.
  const contextPercent = contextWindow && contextTokens !== undefined
    ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : null;
  const contextGauge = contextPercent !== null && contextTokens !== undefined && contextWindow
    ? {
      percent: contextPercent,
      level: contextPercent >= 90 ? 'is-critical' : contextPercent >= 70 ? 'is-near' : '',
      label: t('input.contextUsage', {
        used: formatContextTokens(contextTokens, contextWindow),
        total: formatContextTokens(contextWindow, contextWindow),
        percent: contextPercent,
      }),
    } : null;

  return (
    <form
      ref={formRef}
      className={`input-area ${variant === 'welcome' ? 'input-area--welcome' : ''}`.trim()}
      onSubmit={onSubmit}
    >
      <div className="input-container">
        <div className="input-wrapper">
          <div className="input-left">
            {/* <div className="input-settings">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3"></circle>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
              </svg>
            </div> */}
          </div>
          <div className="input-center">
            <textarea
              ref={textareaRef}
              value={inputText}
              onChange={(e) => onInputChange(e.target.value)}
              onKeyDown={onTextareaKeyDown}
              // The "/" hint is a promise, so it is only made where the slash
              // leads somewhere: a real catalogue, or the sign-in row a visitor
              // gets. Image models and tool-less models keep the plain text.
              placeholder={skillOptions.length || locked ? t('input.placeholderSkills') : t('input.placeholder')}
              disabled={isLoading}
              rows={2}
              spellCheck={false}
            />
          </div>
        </div>
        {menuOpen && (
          <div className="skill-menu" ref={menuRef} role="listbox" aria-label={t('input.skillMenu')}>
            {/* The key hints share the header row: as a footer they cost a whole
                row, which pushed the fifth skill's summary below the fold. */}
            <div className="skill-menu-head">
              <span>{t('input.skillMenu')}</span>
              {!locked && <span className="skill-menu-keys">{t('input.skillMenuKeys')}</span>}
            </div>
            {locked ? (
              <button type="button" role="option" aria-selected="true"
                className="skill-menu-item is-active"
                onMouseDown={(event) => {
                  event.preventDefault()
                  onRequestSignIn?.()
                  setDismissedFor(tokenKey)
                }}>
                <span className="skill-menu-name">{t('input.skillMenuSignIn')}</span>
                <span className="skill-menu-summary">{t('input.skillMenuSignInHint')}</span>
              </button>
            ) : (
              <>
                {matches.length === 0 && <div className="skill-menu-empty">{t('input.skillMenuEmpty')}</div>}
                {matches.map((skill, index) => (
                  <button
                    key={skill.id}
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    className={`skill-menu-item ${index === active ? 'is-active' : ''}`.trim()}
                    // mousedown would blur the textarea and close the menu before the
                    // click lands, so the pick happens on press, not on click.
                    onMouseDown={(event) => { event.preventDefault(); pickSkill(skill) }}
                  >
                    <span className="skill-menu-name">{skill.name}
                      {skill.builtin && <span className="skill-menu-badge">{t('input.skillBuiltin')}</span>}
                    </span>
                    <span className="skill-menu-summary">{skill.summary}</span>
                  </button>
                ))}
              </>
            )}
          </div>
        )}
        {selectedSkills.length > 0 && (
          <div className="skill-chips">
            {selectedSkills.map(id => (
              <span className="skill-chip" key={id}>
                <span className="skill-chip-name">{skillName(id)}</span>
                {onRemoveSkill && (
                  <button type="button" className="skill-chip-remove"
                    aria-label={t('input.skillRemove', { name: skillName(id) })}
                    onClick={() => onRemoveSkill(id)}>×</button>
                )}
              </span>
            ))}
          </div>
        )}
        {supportsFileUpload && (uploadedFiles.length > 0 || isUploadingFile) && (
          <div className="uploaded-file-list">
            {uploadedFiles.map((file) => (
              <div className="uploaded-file-item" key={file.fileId}>
                <span className="uploaded-file-name" title={file.name}>{file.name}</span>
                {onRemoveUploadedFile && (
                  <button
                    type="button"
                    className="uploaded-file-remove"
                    onClick={() => onRemoveUploadedFile(file.fileId)}
                    aria-label={t('input.removeFile', { name: file.name })}
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
            {isUploadingFile && <div className="uploaded-file-uploading">{t('input.uploading')}</div>}
          </div>
        )}
        <div className="send-button-row">
          <div className="send-button-left">
            {supportsFileUpload && (
              <>
                <button
                  type="button"
                  className={`input-attach ${isUploadingFile ? 'is-uploading' : ''}`.trim()}
                  onClick={onClickUpload}
                  disabled={isLoading || isUploadingFile}
                  title={isUploadingFile
                    ? t('input.uploading')
                    : requiresSignIn ? t('input.uploadSignIn') : t('input.upload')}
                  aria-label={requiresSignIn ? t('input.uploadSignIn') : t('input.upload')}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                    <polyline points="7 10 12 15 17 10"></polyline>
                    <line x1="12" y1="15" x2="12" y2="3"></line>
                  </svg>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  className="file-input-hidden"
                  accept={imageOnlyUpload ? imageAccept || 'image/*' : fileAccept}
                  onChange={onFileChange}
                />
              </>
            )}
            {supportsThinking && (
              <button
                type="button"
                className={`input-thinking ${isThinkingEnabled ? 'is-active' : 'is-inactive'}`.trim()}
                onClick={onToggleThinking}
                disabled={isLoading}
                title={isThinkingEnabled ? t('input.disableThinking') : t('input.enableThinking')}
                aria-label={isThinkingEnabled ? t('input.disableThinking') : t('input.enableThinking')}
                aria-pressed={isThinkingEnabled}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9.5 3.5A4.5 4.5 0 0 0 5 8c0 1.55.8 2.9 2 3.7V13a2 2 0 0 0 2 2h1v1H9a2 2 0 0 0-2 2v2.5"></path>
                  <path d="M14.5 3.5A4.5 4.5 0 0 1 19 8c0 1.55-.8 2.9-2 3.7V13a2 2 0 0 1-2 2h-1v1h1a2 2 0 0 1 2 2v2.5"></path>
                  <path d="M9 20.5h6"></path>
                  <path d="M12 6v7"></path>
                </svg>
                <span className="input-thinking-label">{t('input.thinkingLabel')}</span>
              </button>
            )}
            {onCreateImage && <button type="button" className="input-thinking input-image-action is-inactive" aria-label={t('input.imageGeneration')} onClick={onCreateImage} disabled={isLoading} title={t('input.imageHint')}><span className="input-thinking-label">{t('input.imageGeneration')}</span></button>}
            {onToggleAgentMode && (
              <button type="button" className={`input-thinking input-agent-action ${isAgentMode ? 'is-active' : 'is-inactive'}`} onClick={onToggleAgentMode} disabled={isLoading} aria-pressed={isAgentMode} title={t('input.agentHint')}>
                <span className="input-thinking-label">{t('input.agentMode')}</span>
              </button>
            )}
          </div>
          <div className="send-button-right">
            {contextGauge && (
              <span
                className={`input-context ${contextGauge.level}`.trim()}
                title={contextGauge.label}
                aria-label={t('input.contextLabel')}
                data-testid="context-gauge"
              >
                <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
                  <circle className="input-context-track" cx="10" cy="10" r="7.5" />
                  <circle
                    className="input-context-fill"
                    cx="10"
                    cy="10"
                    r="7.5"
                    strokeDasharray={`${CONTEXT_RING_LENGTH * contextGauge.percent / 100} ${CONTEXT_RING_LENGTH}`}
                  />
                </svg>
                <span className="input-context-value">{contextGauge.percent}%</span>
              </span>
            )}
            {
              !isLoading ?
                <button
                  type="submit"
                  aria-label={t('input.send')}
                  disabled={!hasInput || isUploadingFile}
                  className={`input-send ${hasInput ? 'input-send--active' : 'input-send--idle'}`.trim()}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="22" y1="2" x2="11" y2="13"></line>
                    <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
                  </svg>
                </button>
                :
                <button type="button" className='stop-btn input-send' aria-label={t('input.stop')} onClick={onStopSSE}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="6" y="4" width="4" height="16"></rect>
                    <rect x="14" y="4" width="4" height="16"></rect>
                  </svg>
                </button>
            }
          </div>
        </div>
      </div>
    </form>
  );
};

export default ChatInputControl;

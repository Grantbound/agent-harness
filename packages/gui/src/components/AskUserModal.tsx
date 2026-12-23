import React, { useEffect, useMemo, useState } from 'react';
import { CheckIcon, SparklesIcon, XIcon } from './Icons';

// ---------------------------------------------------------------------------
// Exported DTOs (aligned with @grantbound/agent-harness AskUserManager)
// ---------------------------------------------------------------------------

export interface AskUserQuestionItem {
  id: string;
  question: string;
  options: string[];
  multiSelect?: boolean;
  recommendedIndex?: number;
}

export interface PendingAskUser {
  id: string;
  sessionId: string;
  title: string;
  questions: AskUserQuestionItem[];
  createdAt: string;
}

export type AskUserAnswers = Record<string, string | string[]>;

export interface AskUserModalProps {
  question: PendingAskUser;
  /** 'inline' renders as a focused card inside the chat stream; 'modal' renders over a dimmed backdrop. */
  variant?: 'inline' | 'modal';
  submitting?: boolean;
  onAnswer: (questionId: string, answers: AskUserAnswers) => void | Promise<void>;
  onSkip: (questionId: string) => void | Promise<void>;
  onClose?: () => void;
  className?: string;
}

// ---------------------------------------------------------------------------
// AskUserModal
// ---------------------------------------------------------------------------

export function AskUserModal({
  question,
  variant = 'inline',
  submitting = false,
  onAnswer,
  onSkip,
  onClose,
  className,
}: AskUserModalProps) {
  // Single-select selections: questionItemId -> selected option text
  const [singleChoice, setSingleChoice] = useState<Record<string, string>>({});
  // Multi-select selections: questionItemId -> set of selected option texts
  const [multiChoice, setMultiChoice] = useState<Record<string, string[]>>({});
  // Always-available custom write-in input per questionItemId
  const [customInput, setCustomInput] = useState<Record<string, string>>({});
  const [localBusy, setLocalBusy] = useState(false);

  // Reset form state whenever a new PendingAskUser arrives
  useEffect(() => {
    setSingleChoice({});
    setMultiChoice({});
    setCustomInput({});
    setLocalBusy(false);
  }, [question.id]);

  // Esc key closes modal variant when onClose is provided
  useEffect(() => {
    if (variant !== 'modal' || !onClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [variant, onClose]);

  const busy = submitting || localBusy;

  const builtAnswers = useMemo(() => {
    const out: AskUserAnswers = {};
    let answeredCount = 0;

    for (const q of question.questions) {
      const custom = (customInput[q.id] ?? '').trim();
      if (q.multiSelect) {
        const picked = multiChoice[q.id] ?? [];
        const combined = custom ? [...picked, custom] : picked;
        if (combined.length > 0) {
          out[q.id] = combined;
          answeredCount++;
        }
      } else {
        const chosen = custom || (singleChoice[q.id] ?? '').trim();
        if (chosen) {
          out[q.id] = chosen;
          answeredCount++;
        }
      }
    }

    return { answers: out, answeredCount };
  }, [question.questions, singleChoice, multiChoice, customInput]);

  const handleSelectSingle = (itemId: string, option: string) => {
    setSingleChoice(prev => ({
      ...prev,
      [itemId]: prev[itemId] === option ? '' : option,
    }));
    // Clear custom write-in when picking an explicit radio pill so intent is unambiguous
    setCustomInput(prev => (prev[itemId] ? { ...prev, [itemId]: '' } : prev));
  };

  const handleToggleMulti = (itemId: string, option: string) => {
    setMultiChoice(prev => {
      const current = prev[itemId] ?? [];
      const exists = current.includes(option);
      return {
        ...prev,
        [itemId]: exists ? current.filter(v => v !== option) : [...current, option],
      };
    });
  };

  const handleCustomChange = (itemId: string, value: string, isMulti: boolean) => {
    setCustomInput(prev => ({ ...prev, [itemId]: value }));
    if (!isMulti && value.trim().length > 0) {
      setSingleChoice(prev => (prev[itemId] ? { ...prev, [itemId]: '' } : prev));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || builtAnswers.answeredCount === 0) return;
    setLocalBusy(true);
    try {
      await onAnswer(question.id, builtAnswers.answers);
    } finally {
      setLocalBusy(false);
    }
  };

  const handleSkip = async () => {
    if (busy) return;
    setLocalBusy(true);
    try {
      await onSkip(question.id);
    } finally {
      setLocalBusy(false);
    }
  };

  const card = (
    <form
      onSubmit={e => void handleSubmit(e)}
      className={variant === 'modal' ? `modal-card${className ? ` ${className}` : ''}` : className}
      style={
        variant === 'inline'
          ? {
              background: 'var(--surface)',
              border: '1px solid var(--accent)',
              borderRadius: 13,
              boxShadow: 'var(--shadow)',
              padding: '15px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              maxWidth: 720,
              width: '100%',
            }
          : { maxWidth: 620 }
      }
      onClick={e => e.stopPropagation()}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          paddingBottom: 10,
          borderBottom: '1px solid var(--border-soft)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
          <span
            style={{
              width: 28,
              height: 28,
              borderRadius: 8,
              background: 'var(--accent-soft)',
              color: 'var(--accent)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <SparklesIcon size={15} />
          </span>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14.5, fontWeight: 650, color: 'var(--text)' }}>
              {question.title || 'Agent needs clarification'}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              {question.questions.length === 1
                ? '1 clarifying question'
                : `${question.questions.length} clarifying questions`}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="badge info">
            {builtAnswers.answeredCount}/{question.questions.length} answered
          </span>
          {variant === 'modal' && onClose && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Close clarifying questions modal"
              onClick={onClose}
              style={{ padding: 5 }}
            >
              <XIcon size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Numbered Questions */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {question.questions.map((item, qIdx) => {
          const isMulti = Boolean(item.multiSelect);
          const selectedSingle = singleChoice[item.id] ?? '';
          const selectedMulti = multiChoice[item.id] ?? [];
          const writeIn = customInput[item.id] ?? '';

          return (
            <fieldset
              key={item.id}
              style={{
                border: '1px solid var(--border-soft)',
                borderRadius: 10,
                background: 'var(--surface-alt)',
                padding: '11px 12px',
                margin: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 9,
              }}
            >
              <legend
                style={{
                  float: 'left',
                  width: '100%',
                  padding: 0,
                  marginBottom: 2,
                  fontSize: 13.2,
                  fontWeight: 600,
                  color: 'var(--text)',
                  lineHeight: 1.45,
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <span>
                  <span style={{ color: 'var(--accent)', fontFamily: 'var(--mono)', fontSize: 12, marginRight: 7 }}>
                    {qIdx + 1}.
                  </span>
                  {item.question}
                </span>
                {isMulti && (
                  <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--muted)', flexShrink: 0 }}>
                    Select all that apply
                  </span>
                )}
              </legend>

              {/* Options List */}
              {item.options.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7 }}>
                  {item.options.map((opt, optIdx) => {
                    const isRecommended = item.recommendedIndex === optIdx;
                    const isChecked = isMulti ? selectedMulti.includes(opt) : selectedSingle === opt;

                    return (
                      <button
                        key={`${item.id}-opt-${optIdx}`}
                        type="button"
                        role={isMulti ? 'checkbox' : 'radio'}
                        aria-checked={isChecked}
                        disabled={busy}
                        onClick={() =>
                          isMulti ? handleToggleMulti(item.id, opt) : handleSelectSingle(item.id, opt)
                        }
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 8,
                          padding: '7px 11px',
                          borderRadius: 9,
                          border: `1px solid ${
                            isChecked
                              ? 'var(--accent)'
                              : isRecommended
                                ? 'var(--allow)'
                                : 'var(--border)'
                          }`,
                          background: isChecked ? 'var(--accent-soft)' : 'var(--surface)',
                          color: 'var(--text)',
                          fontSize: 12.6,
                          fontWeight: isChecked ? 600 : 450,
                          cursor: busy ? 'not-allowed' : 'pointer',
                          textAlign: 'left',
                          transition: 'background 0.12s, border-color 0.12s',
                        }}
                      >
                        {/* Radio or Checkbox Indicator */}
                        <span
                          aria-hidden="true"
                          style={{
                            width: 15,
                            height: 15,
                            borderRadius: isMulti ? 4 : 999,
                            border: `1.5px solid ${isChecked ? 'var(--accent)' : 'var(--muted)'}`,
                            background: isChecked ? 'var(--accent)' : 'transparent',
                            color: 'var(--accent-ink)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                          }}
                        >
                          {isChecked &&
                            (isMulti ? (
                              <CheckIcon size={10} />
                            ) : (
                              <span
                                style={{
                                  width: 5,
                                  height: 5,
                                  borderRadius: 999,
                                  background: 'var(--accent-ink)',
                                }}
                              />
                            ))}
                        </span>

                        <span>{opt}</span>

                        {isRecommended && (
                          <span
                            style={{
                              fontSize: 10.5,
                              fontWeight: 650,
                              color: 'var(--allow)',
                              background: 'var(--allow-soft)',
                              border: '1px solid var(--allow)',
                              padding: '0 6px',
                              borderRadius: 999,
                              lineHeight: '17px',
                            }}
                          >
                            Recommended
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Always-present Custom Write-in Input */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="text"
                  disabled={busy}
                  value={writeIn}
                  onChange={e => handleCustomChange(item.id, e.target.value, isMulti)}
                  placeholder={
                    item.options.length > 0
                      ? isMulti
                        ? 'Add a custom answer (optional)…'
                        : 'Or write a custom answer…'
                      : 'Type your answer…'
                  }
                  aria-label={`Custom answer for question ${qIdx + 1}`}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    padding: '7px 10px',
                    borderRadius: 8,
                    border: `1px solid ${writeIn.trim() ? 'var(--accent)' : 'var(--border)'}`,
                    background: 'var(--surface)',
                    color: 'var(--text)',
                    fontSize: 12.6,
                  }}
                />
              </div>
            </fieldset>
          );
        })}
      </div>

      {/* Footer Actions */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          paddingTop: 6,
          borderTop: '1px solid var(--border-soft)',
          flexWrap: 'wrap',
        }}
      >
        <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
          Your answer resumes the paused agent turn.
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button type="button" className="btn subtle" disabled={busy} onClick={() => void handleSkip()}>
            Skip
          </button>
          <button
            type="submit"
            className="btn primary"
            disabled={busy || builtAnswers.answeredCount === 0}
          >
            {busy ? 'Submitting…' : 'Submit'}
          </button>
        </div>
      </div>
    </form>
  );

  if (variant === 'modal') {
    return (
      <div
        className="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label={question.title || 'Clarifying questions'}
        onClick={() => onClose?.()}
      >
        {card}
      </div>
    );
  }

  return card;
}

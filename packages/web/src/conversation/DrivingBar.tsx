import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icon';
import { driving } from '../lib/driving';
import { speech, speechSupported, splitSentences } from '../lib/speech';
import { focusOnTap } from '../lib/tap';
import { useSpeech } from './ReadAloud';
import { markdownToSpeech } from './speechText';

/** What the driving bar needs from the agent screen: the composer's field and its send. */
export interface DrivingControls {
  field: () => HTMLTextAreaElement | null;
  send: () => void;
  canSend: boolean;
  sending: boolean;
}

/** The latest message of the conversation: its key (its last text's id, as the speaker under it uses) and text. */
export interface LatestMessage {
  key: string;
  text: string;
}

/**
 * Driving mode: three big buttons at the top of the Conversation tab. Speak opens the keyboard on the composer
 * (dictate with the keyboard's mic: plain HTTP pages get no speech recognition), Send is the composer's own send,
 * Listen reads the latest message with the read-aloud player and is green while there is one not heard yet.
 */
export function DrivingBar({
  terminalId,
  owner,
  latest,
  controls,
}: {
  terminalId: string;
  owner: string;
  latest: LatestMessage | null;
  controls: DrivingControls;
}) {
  const s = useSpeech();
  const [heard, setHeardState] = useState(() => driving.heard(terminalId));
  const [hint, setHint] = useState(false);
  const speak = useRef<HTMLButtonElement | null>(null);
  const focusedAt = useRef(0);
  const { field } = controls;

  // What is on screen when driving mode opens counts as seen: only later messages turn Listen green.
  useEffect(() => {
    if (latest && heard === null) {
      driving.setHeard(terminalId, latest.key);
      setHeardState(latest.key);
    }
  }, [latest, heard, terminalId]);

  // Focus inside the touch itself (task 22): iOS raises the keyboard only for a focus made during the tap.
  useEffect(() => {
    const btn = speak.current;
    return btn ? focusOnTap(btn, field) : undefined;
  }, [field]);

  // The hint goes when the composer loses focus (keyboard closed, or sent from elsewhere).
  useEffect(() => {
    const el = field();
    if (!el) return;
    const focused = () => {
      focusedAt.current = performance.now();
    };
    const blurred = () => setHint(false);
    el.addEventListener('focus', focused);
    el.addEventListener('blur', blurred);
    return () => {
      el.removeEventListener('focus', focused);
      el.removeEventListener('blur', blurred);
    };
  }, [field]);

  const ready = latest !== null && heard !== null && latest.key !== heard;
  const mine = latest !== null && s.owner === owner && s.key === latest.key;
  const playing = mine && s.playing;
  const canListen = latest !== null && speechSupported();

  const onSpeak = () => {
    const el = field();
    if (!el) return;
    // Already focused for a while (the keyboard may have been put away without a blur, Android): focus again.
    if (document.activeElement === el && performance.now() - focusedAt.current > 600) el.blur();
    if (document.activeElement !== el) el.focus();
    setHint(true);
  };

  const onListen = () => {
    if (!latest) return;
    driving.setHeard(terminalId, latest.key);
    setHeardState(latest.key);
    // Synchronous: iOS only lets speech start inside the tap.
    if (mine) speech.toggle();
    else speech.start(owner, latest.key, splitSentences(markdownToSpeech(latest.text)));
  };

  return (
    <section className="drive" aria-label="Driving mode">
      <div className="drive-row">
        <button
          type="button"
          ref={speak}
          className="drive-btn drive-speak"
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onSpeak}
        >
          <Icon name="mic" size={24} />
          <span>Speak</span>
        </button>
        <button
          type="button"
          className="drive-btn drive-send"
          disabled={!controls.canSend}
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setHint(false);
            controls.send();
          }}
        >
          {controls.sending ? <Icon name="spinner" size={24} spin /> : <Icon name="send" size={24} />}
          <span>Send</span>
        </button>
        <button
          type="button"
          className={`drive-btn drive-listen${ready ? ' ready' : ''}`}
          disabled={!canListen}
          aria-label={playing ? 'Pause reading' : ready ? 'Listen to the new reply' : 'Listen to the latest reply'}
          aria-pressed={playing}
          onClick={onListen}
        >
          <Icon name={playing ? 'pause' : 'volume'} size={24} />
          <span>{playing ? 'Pause' : 'Listen'}</span>
        </button>
      </div>
      {hint && (
        <p className="drive-hint" role="status">
          Tap 🎤 on the keyboard to dictate
        </p>
      )}
    </section>
  );
}

// Trial mode: without a license key, each app session plays for TRIAL_MINUTES, then the sound stops
// until the app is restarted or a key is entered. Keys are verified offline in the Electron main process.
import { useEffect, useState } from 'react';
import { engine } from './audio/engine';
import { t } from './i18n';

export const TRIAL_MINUTES = 20;
export const PURCHASE_URL = 'https://locklee.gumroad.com/l/drumduino';
const START_KEY = 'drumduino.trialStart';

type Status = { valid: true; name: string; plan?: string } | { valid: false; reason: string };

/** Session start survives a window reload (language switch) but not an app restart. */
function sessionStart(): number {
  try {
    const v = Number(sessionStorage.getItem(START_KEY));
    if (v > 0) return v;
    const now = Date.now();
    sessionStorage.setItem(START_KEY, String(now));
    return now;
  } catch {
    return Date.now();
  }
}

export function useLicense() {
  const [status, setStatus] = useState<Status | null>(null);
  useEffect(() => {
    const dd = window.drumduino;
    if (!dd?.licenseStatus) setStatus({ valid: false, reason: 'web' });
    else void dd.licenseStatus().then(setStatus);
  }, []);
  return { status, setStatus };
}

function LicenseDialog({ onClose, onActivated }: { onClose: () => void; onActivated: (s: Status) => void }) {
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const activate = async () => {
    setBusy(true);
    const st = (await window.drumduino?.activateLicense?.(key.trim())) ?? { valid: false, reason: 'web' };
    setBusy(false);
    if (st.valid) onActivated(st);
    else setError(t("license key ไม่ถูกต้อง ({0})", st.reason));
  };
  return (
    <div className="license-backdrop" role="dialog" aria-modal="true" aria-labelledby="license-title" onClick={onClose}>
      <div className="license-dialog" onClick={(e) => e.stopPropagation()}>
        <h2 id="license-title">{t("ใส่ license key")}</h2>
        <p className="muted">{t("วาง key ที่ได้รับทางอีเมลหลังสั่งซื้อ")}</p>
        <textarea className="input license-key" rows={4} value={key} onChange={(e) => { setKey(e.target.value); setError(''); }} placeholder="DD1.…" spellCheck={false} autoFocus />
        {error && <p className="license-error" role="alert">{error}</p>}
        <div className="license-actions">
          <a className="btn" href={PURCHASE_URL} target="_blank" rel="noreferrer">{t("ซื้อ license")}</a>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t("ยกเลิก")}</button>
          <button type="button" className="btn primary" disabled={!key.trim() || busy} onClick={activate}>{t("เปิดใช้งาน")}</button>
        </div>
      </div>
    </div>
  );
}

/** Top-bar pill: "TRIAL · 17 min left" with an activate button, and the end-of-trial screen. */
export function TrialBar() {
  const { status, setStatus } = useLicense();
  const [now, setNow] = useState(Date.now());
  const [dialog, setDialog] = useState(false);
  const start = sessionStart();
  const trial = status !== null && !status.valid;
  const left = Math.max(0, start + TRIAL_MINUTES * 60_000 - now);
  const ended = trial && left === 0;

  useEffect(() => {
    if (!trial) return;
    const id = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(id);
  }, [trial]);

  useEffect(() => {
    engine.setLocked(ended);
  }, [ended]);

  if (!trial) return null;
  return (
    <>
      <button type="button" className="trial-pill" onClick={() => setDialog(true)} title={t("ใส่ license key")}>
        TRIAL · {t("เหลือ {0} นาที", Math.ceil(left / 60_000))}
      </button>
      {ended && !dialog && (
        <div className="license-backdrop" role="dialog" aria-modal="true" aria-labelledby="trial-ended">
          <div className="license-dialog">
            <h2 id="trial-ended">{t("หมดเวลาทดลองของรอบนี้")}</h2>
            <p className="muted">{t("รุ่นทดลองเล่นได้ครั้งละ {0} นาที ปิดแล้วเปิดแอปใหม่เพื่อเล่นต่อ หรือใส่ license key เพื่อเล่นได้ไม่จำกัด", TRIAL_MINUTES)}</p>
            <div className="license-actions">
              <a className="btn" href={PURCHASE_URL} target="_blank" rel="noreferrer">{t("ซื้อ license")}</a>
              <span className="spacer" />
              <button type="button" className="btn primary" onClick={() => setDialog(true)}>{t("ใส่ license key")}</button>
            </div>
          </div>
        </div>
      )}
      {dialog && <LicenseDialog onClose={() => setDialog(false)} onActivated={(s) => { setStatus(s); setDialog(false); }} />}
    </>
  );
}

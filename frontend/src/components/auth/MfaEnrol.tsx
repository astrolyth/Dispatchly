import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import type { ApiError } from '../../types';

const post = (url: string, body: unknown = {}) =>
  fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

/**
 * Two-step sign-in enrolment: scan the QR code, confirm one code, then keep the recovery codes.
 * Works from the Security page (signed in) and from the login page (the setup cookie a must-enrol role gets).
 */
export function MfaEnrol({ onDone }: { onDone: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      const res = await post('/api/auth/mfa/setup');
      const body: ApiError & { otpauthUrl?: string; secret?: string } = await res.json();
      if (!live) return;
      if (!res.ok || !body.otpauthUrl || !body.secret) return setError(body.error ?? 'Could not start setup');
      setSetup({ secret: body.secret, qr: await QRCode.toDataURL(body.otpauthUrl, { margin: 1, width: 192 }) });
    })().catch(() => live && setError('Could not start setup'));
    return () => {
      live = false;
    };
  }, []);

  const enable = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const code = new FormData(e.currentTarget).get('code');
    const res = await post('/api/auth/mfa/enable', { code });
    const body: ApiError & { recoveryCodes?: string[] } = await res.json();
    setBusy(false);
    if (!res.ok || !body.recoveryCodes) return setError(body.error ?? 'That code did not work');
    setCodes(body.recoveryCodes);
  };

  if (codes) {
    const text = codes.join('\n');
    return (
      <div className="space-y-3">
        <p className="text-sm text-gray-700">
          Two-step sign-in is on. Keep these recovery codes somewhere safe: each one signs you in once if you lose your
          phone. They will not be shown again.
        </p>
        <pre className="bg-gray-50 border border-gray-200 rounded p-3 text-sm font-mono grid grid-cols-2 gap-1">{text}</pre>
        <div className="flex gap-2">
          <button type="button" className="btn-secondary" onClick={() => navigator.clipboard?.writeText(text)}>
            Copy
          </button>
          <a className="btn-secondary" download="dispatchly-recovery-codes.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`}>
            Download
          </a>
          <button type="button" className="btn-primary" onClick={onDone}>
            I have saved them
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {error && (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      )}
      {setup ? (
        <form onSubmit={enable} className="space-y-3">
          <p className="text-sm text-gray-700">
            Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…), then enter
            the 6-digit code it shows.
          </p>
          <img src={setup.qr} alt="QR code for your authenticator app" width={192} height={192} />
          <p className="text-xs text-gray-500">
            Can't scan? Enter this key: <code className="font-mono break-all">{setup.secret}</code>
          </p>
          <label htmlFor="mfa-enrol-code" className="label">
            Code from the app
          </label>
          <input
            id="mfa-enrol-code"
            name="code"
            inputMode="numeric"
            pattern="\d{6}"
            maxLength={6}
            autoComplete="one-time-code"
            required
            className="input w-40"
          />
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? 'Checking…' : 'Turn on'}
          </button>
        </form>
      ) : (
        !error && <p className="text-sm text-gray-500">Preparing…</p>
      )}
    </div>
  );
}

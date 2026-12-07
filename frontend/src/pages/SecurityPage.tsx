import { useEffect, useRef, useState } from 'react';
import { type ActionFunctionArgs, useFetcher, useLoaderData, useRevalidator } from 'react-router-dom';
import { MfaEnrol } from '../components/auth/MfaEnrol';
import { PageHeader } from '../components/layout/Layout';
import type { ApiError } from '../types';

export async function securityLoader(): Promise<{ enabled: boolean; required: boolean }> {
  const res = await fetch('/api/auth/mfa', { credentials: 'include' });
  if (!res.ok) throw new Response('Failed to load security settings', { status: res.status });
  return res.json();
}

export async function securityAction({ request }: ActionFunctionArgs) {
  const form = await request.formData();
  if (form.get('_intent') === 'disable_mfa') {
    const res = await fetch('/api/auth/mfa/disable', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: form.get('password'), code: form.get('code') }),
    });
    const body: ApiError = await res.json().catch(() => ({ error: 'Request failed' }));
    return res.ok ? { ok: true } : { error: body.error };
  }
  if (form.get('new_password') !== form.get('confirm')) return { error: 'The new passwords do not match' };
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ current_password: form.get('current_password'), new_password: form.get('new_password') }),
  });
  const body: ApiError = await res.json().catch(() => ({ error: 'Request failed' }));
  return res.ok ? { ok: true } : { error: body.error };
}

function ChangePasswordCard() {
  const fetcher = useFetcher<typeof securityAction>();
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data && 'ok' in fetcher.data) formRef.current?.reset();
  }, [fetcher.state, fetcher.data]);

  return (
    <div className="card p-6 max-w-md">
      <h2 className="text-sm font-semibold text-gray-700 mb-1">Change password</h2>
      <p className="text-xs text-gray-500 mb-4">You stay signed in here; every other session is signed out.</p>
      <fetcher.Form ref={formRef} method="post" className="space-y-3">
        <div>
          <label htmlFor="current_password" className="label">
            Current password
          </label>
          <input id="current_password" name="current_password" type="password" required autoComplete="current-password" className="input" />
        </div>
        <div>
          <label htmlFor="new_password" className="label">
            New password
          </label>
          <input id="new_password" name="new_password" type="password" minLength={8} required autoComplete="new-password" className="input" />
        </div>
        <div>
          <label htmlFor="confirm" className="label">
            Confirm new password
          </label>
          <input id="confirm" name="confirm" type="password" minLength={8} required autoComplete="new-password" className="input" />
        </div>
        {fetcher.data && 'error' in fetcher.data && (
          <p className="text-sm text-red-600" role="alert">
            {fetcher.data.error}
          </p>
        )}
        {fetcher.data && 'ok' in fetcher.data && (
          <p className="text-sm text-green-700" role="status">
            Password changed.
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={fetcher.state !== 'idle'}>
          {fetcher.state !== 'idle' ? 'Saving…' : 'Change password'}
        </button>
      </fetcher.Form>
    </div>
  );
}

function MfaCard() {
  const { enabled, required } = useLoaderData<typeof securityLoader>();
  const revalidator = useRevalidator();
  const fetcher = useFetcher<typeof securityAction>();
  const [enrolling, setEnrolling] = useState(false);

  return (
    <div className="card p-6 max-w-md">
      <h2 className="text-sm font-semibold text-gray-700 mb-1">Two-step sign-in</h2>
      <p className="text-xs text-gray-500 mb-4">
        {enabled
          ? 'On: signing in needs your password and a code from your authenticator app.'
          : 'Off: add a code from an authenticator app to your password.'}
        {required && ' Your role requires it.'}
      </p>
      {enabled ? (
        required ? null : (
          <fetcher.Form method="post" className="space-y-3">
            <input type="hidden" name="_intent" value="disable_mfa" />
            <input name="password" type="password" required autoComplete="current-password" placeholder="Password" aria-label="Password" className="input" />
            <input name="code" required inputMode="numeric" maxLength={6} autoComplete="one-time-code" placeholder="6-digit code" aria-label="Code from your app" className="input w-40" />
            {fetcher.data && 'error' in fetcher.data && (
              <p className="text-sm text-red-600" role="alert">
                {fetcher.data.error}
              </p>
            )}
            <button type="submit" className="btn-secondary" disabled={fetcher.state !== 'idle'}>
              Turn off
            </button>
          </fetcher.Form>
        )
      ) : enrolling ? (
        <MfaEnrol
          onDone={() => {
            setEnrolling(false);
            revalidator.revalidate();
          }}
        />
      ) : (
        <button type="button" className="btn-primary" onClick={() => setEnrolling(true)}>
          Turn on
        </button>
      )}
    </div>
  );
}

export default function SecurityPage() {
  return (
    <div>
      <PageHeader title="Security" subtitle="Your password and sign-in settings" />
      <div className="p-8 space-y-6">
        <ChangePasswordCard />
        <MfaCard />
      </div>
    </div>
  );
}

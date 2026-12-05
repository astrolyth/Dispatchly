import { useState } from 'react';
import {
  type ActionFunctionArgs,
  Form,
  Link,
  redirect,
  useActionData,
  useLoaderData,
  useNavigate,
  useNavigation,
} from 'react-router-dom';
import { MfaEnrol } from '../components/auth/MfaEnrol';
import type { ApiError } from '../types';

// Sign-in is one or two steps: password, then (if enrolled) a code from the authenticator app.
// A role that must use two-step sign-in but has not enrolled sets it up here before getting a session.
export async function loginAction({
  request,
}: ActionFunctionArgs): Promise<Response | { error?: string; step?: 'mfa' | 'setup' }> {
  const formData = await request.formData();
  const from = String(formData.get('from') || '/');

  if (formData.get('_step') === 'mfa') {
    const res = await fetch('/api/auth/mfa/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ code: formData.get('code') }),
    });
    if (!res.ok) {
      const { error }: ApiError = await res.json().catch(() => ({ error: 'Verification failed' }));
      // An expired step means starting over with the password.
      return res.status === 401 ? { error } : { step: 'mfa', error };
    }
    return redirect(from);
  }

  const email = formData.get('email');
  const password = formData.get('password');

  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ email, password }),
  });

  if (!res.ok) {
    const { error }: ApiError = await res.json().catch(() => ({ error: 'Login failed' }));
    return { error };
  }
  const body: { mfaRequired?: boolean; mfaSetupRequired?: boolean } = await res.json();
  if (body.mfaRequired) return { step: 'mfa' };
  if (body.mfaSetupRequired) return { step: 'setup' };
  return redirect(from);
}

function CodeStep({ from, error, busy }: { from: string; error?: string; busy: boolean }) {
  const [recovery, setRecovery] = useState(false);
  return (
    <Form method="post" noValidate>
      <input type="hidden" name="_step" value="mfa" />
      <input type="hidden" name="from" value={from} />
      {error && (
        <div
          className="mb-4 rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700"
          role="alert"
        >
          {error}
        </div>
      )}
      <label htmlFor="code" className="label">
        {recovery ? 'Recovery code' : 'Code from your authenticator app'}
      </label>
      <input
        key={recovery ? 'recovery' : 'totp'}
        id="code"
        name="code"
        required
        autoComplete="one-time-code"
        inputMode={recovery ? 'text' : 'numeric'}
        maxLength={recovery ? 10 : 6}
        className="input mb-4"
      />
      <button type="submit" disabled={busy} className="btn btn-primary w-full justify-center">
        {busy ? 'Checking…' : 'Verify'}
      </button>
      <button
        type="button"
        className="btn-ghost text-xs w-full mt-3"
        onClick={() => setRecovery(!recovery)}
      >
        {recovery ? 'Use the authenticator app instead' : 'Use a recovery code'}
      </button>
    </Form>
  );
}

// Messages for /login?error=… set by the SSO callback
const SSO_ERRORS: Partial<Record<string, string>> = {
  sso_no_account: 'No Dispatchly account uses that email address. Ask an admin to add you.',
  sso_no_email: 'Your sign-in provider did not share a verified email address.',
};

/** What to offer: SSO button, password form, or both (GET /api/auth/config). */
export async function loginLoader(): Promise<{
  sso: boolean;
  ssoLabel: string;
  passwordLogin: boolean;
}> {
  const res = await fetch('/api/auth/config');
  return res.ok ? res.json() : { sso: false, ssoLabel: 'SSO', passwordLogin: true };
}

export default function LoginPage() {
  const config = useLoaderData<typeof loginLoader>();
  const [showPassword, setShowPassword] = useState(false);
  const passwordForm = config.passwordLogin || showPassword;
  const actionData = useActionData<typeof loginAction>();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const step = actionData && 'step' in actionData ? actionData.step : undefined;
  const isSubmitting = navigation.state === 'submitting';

  // Preserve the redirect destination through the form
  const query = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
  const from = query.get('from') || '/';
  const ssoError = SSO_ERRORS[query.get('error') ?? ''];

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <div className="w-full max-w-sm">
        {/* Logo / brand */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center gap-2 mb-2">
            <svg className="w-8 h-8 text-blue-600" viewBox="0 0 24 24" fill="currentColor">
              <path
                d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"
                stroke="currentColor"
                strokeWidth="2"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="text-2xl font-bold text-gray-900">Dispatchly</span>
          </div>
          <p className="text-sm text-gray-500">IT Help Desk — Sign in to your account</p>
        </div>

        <div className="card p-6">
          {step === 'setup' ? (
            <>
              <h2 className="text-sm font-semibold text-gray-700 mb-3">Set up two-step sign-in</h2>
              <p className="text-xs text-gray-500 mb-4">
                Your role requires it before you can continue.
              </p>
              <MfaEnrol onDone={() => navigate(from)} />
            </>
          ) : step === 'mfa' ? (
            <CodeStep from={from} error={actionData?.error} busy={isSubmitting} />
          ) : (
            <>
              {ssoError && (
                <div
                  className="mb-4 rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700"
                  role="alert"
                >
                  {ssoError}
                </div>
              )}
              {config.sso && (
                // A full page load, not a router link: the API redirects to the identity provider.
                <a href="/api/auth/oidc/start" className="btn btn-primary w-full justify-center">
                  Sign in with {config.ssoLabel}
                </a>
              )}
              {config.sso && passwordForm && (
                <div className="flex items-center gap-3 my-5 text-xs text-gray-400">
                  <span className="flex-1 border-t border-gray-200" />
                  or
                  <span className="flex-1 border-t border-gray-200" />
                </div>
              )}
              {!passwordForm && (
                <button
                  type="button"
                  className="btn-ghost text-xs w-full mt-3"
                  onClick={() => setShowPassword(true)}
                >
                  Admin sign-in
                </button>
              )}
              {passwordForm && (
                <Form method="post" noValidate>
                  <input type="hidden" name="from" value={from} />

                  {actionData?.error && (
                    <div className="mb-4 rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">
                      {actionData.error}
                    </div>
                  )}

                  <div className="mb-4">
                    <label htmlFor="email" className="label">
                      Email address
                    </label>
                    <input
                      id="email"
                      name="email"
                      type="email"
                      autoComplete="email"
                      required
                      className="input"
                      placeholder="you@example.com"
                    />
                  </div>

                  <div className="mb-6">
                    <label htmlFor="password" className="label">
                      Password
                    </label>
                    <input
                      id="password"
                      name="password"
                      type="password"
                      autoComplete="current-password"
                      required
                      className="input"
                      placeholder="••••••••"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="btn btn-primary w-full justify-center"
                  >
                    {isSubmitting ? 'Signing in…' : 'Sign in'}
                  </button>
                  <p className="text-center text-sm mt-4">
                    <Link to="/reset-password" className="text-blue-600 hover:underline">
                      Forgot password?
                    </Link>
                  </p>
                </Form>
              )}
            </>
          )}
        </div>

        {/* Dev hint */}
        {import.meta.env.DEV && (
          <div className="mt-6 card p-4 text-xs text-gray-500">
            <p className="font-medium text-gray-600 mb-2">Demo accounts (password: password123)</p>
            <div className="grid grid-cols-2 gap-1">
              {[
                ['admin@dispatchly.com', 'Admin'],
                ['manager@dispatchly.com', 'Manager'],
                ['agent@dispatchly.com', 'Agent'],
                ['tech@dispatchly.com', 'Technician'],
                ['specialist@dispatchly.com', 'Specialist'],
                ['hr@dispatchly.com', 'HR'],
                ['client@dispatchly.com', 'Client'],
              ].map(([email, label]) => (
                <button
                  key={email}
                  type="button"
                  onClick={() => {
                    // Both inputs are rendered above with these ids.
                    (document.getElementById('email') as HTMLInputElement).value = email;
                    (document.getElementById('password') as HTMLInputElement).value = 'password123';
                  }}
                  className="text-left text-blue-600 hover:underline"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

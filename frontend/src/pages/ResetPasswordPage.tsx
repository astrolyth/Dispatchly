import { type ActionFunctionArgs, Form, Link, useActionData, useNavigation, useSearchParams } from 'react-router-dom';
import type { ApiError } from '../types';

// One page, two steps: without ?token= it asks for an email (forgot); with it, a new password (reset).
export async function resetPasswordAction({ request }: ActionFunctionArgs) {
  const form = await request.formData();
  const token = form.get('token');
  if (!token) {
    const res = await fetch('/api/auth/forgot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: form.get('email') }),
    });
    if (!res.ok) {
      const { error }: ApiError = await res.json().catch(() => ({ error: 'Request failed' }));
      return { error };
    }
    return { sent: true };
  }

  if (form.get('password') !== form.get('confirm')) return { error: 'The passwords do not match' };
  const res = await fetch('/api/auth/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, password: form.get('password') }),
  });
  if (!res.ok) {
    const { error }: ApiError = await res.json().catch(() => ({ error: 'Reset failed' }));
    return { error };
  }
  return { done: true };
}

export default function ResetPasswordPage() {
  const result = useActionData<typeof resetPasswordAction>();
  const navigation = useNavigation();
  const [params] = useSearchParams();
  const token = params.get('token');
  const busy = navigation.state === 'submitting';

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <div className="w-full max-w-sm">
        <h1 className="text-xl font-bold text-gray-900 text-center mb-6">
          {token ? 'Choose a new password' : 'Reset your password'}
        </h1>
        <div className="card p-6">
          {result && 'error' in result && result.error && (
            <div className="mb-4 rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700" role="alert">
              {result.error}
            </div>
          )}

          {result && 'sent' in result ? (
            <p className="text-sm text-gray-700" role="status">
              If an account uses that address, we have emailed it a link to reset the password. The link works for
              60 minutes.
            </p>
          ) : result && 'done' in result ? (
            <p className="text-sm text-gray-700" role="status">
              Your password has been changed and you have been signed out everywhere.{' '}
              <Link to="/login" className="text-blue-600 hover:underline">
                Sign in
              </Link>
            </p>
          ) : token ? (
            <Form method="post">
              <input type="hidden" name="token" value={token} />
              <label htmlFor="password" className="label">
                New password
              </label>
              <input id="password" name="password" type="password" minLength={8} required autoComplete="new-password" className="input mb-4" />
              <label htmlFor="confirm" className="label">
                Confirm new password
              </label>
              <input id="confirm" name="confirm" type="password" minLength={8} required autoComplete="new-password" className="input mb-6" />
              <button type="submit" disabled={busy} className="btn btn-primary w-full justify-center">
                {busy ? 'Saving…' : 'Change password'}
              </button>
            </Form>
          ) : (
            <Form method="post">
              <label htmlFor="email" className="label">
                Email address
              </label>
              <input id="email" name="email" type="email" required autoComplete="email" className="input mb-6" />
              <button type="submit" disabled={busy} className="btn btn-primary w-full justify-center">
                {busy ? 'Sending…' : 'Email me a reset link'}
              </button>
            </Form>
          )}
        </div>
        <p className="text-center text-sm mt-4">
          <Link to="/login" className="text-blue-600 hover:underline">
            Back to sign in
          </Link>
        </p>
      </div>
    </div>
  );
}

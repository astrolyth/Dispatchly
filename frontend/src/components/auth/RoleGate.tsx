/**
 * RoleGate — conditionally renders children based on the current user's role.
 *
 * Usage:
 *   <RoleGate roles={['admin', 'manager']}>
 *     <AdminOnlyButton />
 *   </RoleGate>
 *
 *   <RoleGate roles={['admin']} fallback={<p>Access denied</p>}>
 *     <AdminPanel />
 *   </RoleGate>
 */

import type { ReactNode } from 'react';
import { useHasRole } from '../../context/AuthContext';
import type { Role } from '../../types';

export function RoleGate({
  roles = [],
  fallback = null,
  children,
}: {
  roles?: Role[];
  fallback?: ReactNode;
  children: ReactNode;
}) {
  const allowed = useHasRole(...roles);
  return allowed ? children : fallback;
}

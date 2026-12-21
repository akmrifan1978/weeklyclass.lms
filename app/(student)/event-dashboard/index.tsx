import React from 'react';

import { EventDashboard } from '@/features/events/EventDashboard';
import { PermissionGuard } from '@/components/shared/RoleGuard';
import { CrashBoundary } from '@/components/shared/CrashBoundary';

/**
 * The same dashboard again, inside the student area.
 *
 * WHY A THIRD COPY. A section turns away anybody whose role is not its own,
 * whatever permissions they hold - so a student granted VIEW_EVENT_DASHBOARD
 * had a grant the database honoured and no screen that would open. Two of the
 * people actually running the gathering's desk are students, which is not an
 * edge case here: the helpers are drawn from the class.
 *
 * The screen itself is unchanged. What a person may see and change inside it
 * is decided by their permissions, not by which of the three doors they came
 * through - eventFinance is readable with VIEW_EVENT_DASHBOARD and writable
 * with MANAGE_EVENT_FINANCE, and the rules say nothing about roles.
 */
export default function StudentEventDashboard() {
  return (
    <PermissionGuard permission="VIEW_EVENT_DASHBOARD">
      <CrashBoundary where="events dashboard (student assistant)">
        <EventDashboard route="(student)" />
      </CrashBoundary>
    </PermissionGuard>
  );
}

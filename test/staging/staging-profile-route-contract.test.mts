/**
 * PZD-56: keep intended staging account-scoped profile routes explicit.
 * Prevents recurrence of the personal-records / badge-sync ingress omission class.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isStagingRankedRoute } from '../../src/staging/staging-server.mts';
import { diagnosticRoute } from '../../src/diagnostics/http-correlation.mts';

/** Intended staging profile/account-scoped HTTP surface — method+path exact. */
const INTENDED_STAGING_PROFILE_ROUTES: ReadonlyArray<{
  readonly path: string;
  readonly method: string;
  readonly diagnostic: string;
}> = [
  { path: '/v1/profile/me/badges', method: 'GET', diagnostic: 'profile_badges' },
  {
    path: '/v1/profile/me/badges/practice/sync',
    method: 'POST',
    diagnostic: 'profile_badge_sync',
  },
  {
    path: '/v1/profile/me/personal-records',
    method: 'GET',
    diagnostic: 'profile_personal_records',
  },
  {
    path: '/v1/profile/me/personal-records/practice/sync',
    method: 'POST',
    diagnostic: 'profile_personal_records',
  },
  {
    path: '/v1/diagnostics/reports',
    method: 'POST',
    diagnostic: 'diagnostic_report',
  },
  {
    path: '/v1/profile/me/public-settings',
    method: 'GET',
    diagnostic: 'public_profile',
  },
  {
    path: '/v1/profile/me/public-settings',
    method: 'PATCH',
    diagnostic: 'public_profile',
  },
  {
    path: '/v1/profile/me/avatar',
    method: 'PUT',
    diagnostic: 'public_profile_avatar',
  },
  {
    path: '/v1/players/11111111-1111-4111-8111-111111111111/profile',
    method: 'GET',
    diagnostic: 'public_profile',
  },
  {
    path: '/v1/players/11111111-1111-4111-8111-111111111111/avatar',
    method: 'GET',
    diagnostic: 'public_profile_avatar',
  },
  {
    path: '/v1/players/11111111-1111-4111-8111-111111111111/reports',
    method: 'POST',
    diagnostic: 'public_profile_report',
  },
  {
    path: '/v1/players/11111111-1111-4111-8111-111111111111/block',
    method: 'DELETE',
    diagnostic: 'public_profile_block',
  },
  {
    path: '/v1/profile/me/public-data',
    method: 'DELETE',
    diagnostic: 'public_profile',
  },
  {
    path: '/v1/profile/support',
    method: 'GET',
    diagnostic: 'public_profile_report',
  },
  {
    path: '/v1/moderation/reports/11111111-1111-4111-8111-111111111111/resolve',
    method: 'POST',
    diagnostic: 'public_profile_report',
  },
  {
    path: '/v1/moderation/avatars',
    method: 'GET',
    diagnostic: 'public_profile_avatar',
  },
  {
    path: '/v1/moderation/avatars/11111111-1111-4111-8111-111111111111',
    method: 'GET',
    diagnostic: 'public_profile_avatar',
  },
  {
    path: '/v1/moderation/avatars/11111111-1111-4111-8111-111111111111/resolve',
    method: 'POST',
    diagnostic: 'public_profile_avatar',
  },
];

test('intended staging profile routes are forwarded with correct methods', () => {
  for (const route of INTENDED_STAGING_PROFILE_ROUTES) {
    assert.equal(
      isStagingRankedRoute(route.path, route.method),
      true,
      `${route.method} ${route.path} must forward`,
    );
    assert.equal(
      diagnosticRoute(route.path),
      route.diagnostic,
      `${route.path} must classify as ${route.diagnostic}`,
    );
  }
});

test('unsupported profile methods and adjacent paths stay closed', () => {
  // Badge collection path remains method-agnostic (legacy); sync/personal-records are exact.
  assert.equal(isStagingRankedRoute('/v1/profile/me/badges/practice/sync', 'GET'), false);
  assert.equal(isStagingRankedRoute('/v1/profile/me/personal-records', 'POST'), false);
  assert.equal(
    isStagingRankedRoute('/v1/profile/me/personal-records/practice/sync', 'GET'),
    false,
  );
  assert.equal(isStagingRankedRoute('/v1/profile/me', 'GET'), false);
  assert.equal(isStagingRankedRoute('/v1/profile/me/unknown', 'GET'), false);
  assert.equal(diagnosticRoute('/v1/profile/me/unknown'), 'profile_other');
});

import { z } from 'zod';
import { SEMVER_PATTERN } from '@/domain/appVersion/semver';
import { APP_PLATFORMS } from './appVersion.service';

const semver = z.string().trim().max(64).regex(SEMVER_PATTERN, 'semantic version (1.4.0)');

export const policyQuerySchema = {
  query: z.object({
    platform: z.enum(APP_PLATFORMS).default('macos'),
    version: semver.optional(),
  }),
};

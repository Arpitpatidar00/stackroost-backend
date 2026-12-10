/**
 * Seeds the two launch plans (Pro, Max) (idempotent: upsert by key; existing plans keep
 * their modules unless --force). Prices are NOT created here — they live in
 * Paddle: create them through the admin API (POST /v1/admin/plans/:id/prices),
 * which creates the Paddle product + price and mirrors them.
 *
 *   npm run seed:plans [-- --force]
 */
import { createPrisma } from '../src/db/prisma';
import { FEATURE_IDS, MODULE_IDS } from '../src/domain/catalog/modules';

// The two launch plans, as on the website's pricing page (Pro / Max).
const PRO_MODULES = [
  'homebrew',
  'ports',
  'docker',
  'projects',
  'doctor',
  'maclean',
  'claude',
  'toolbox',
];

const PLANS = [
  {
    key: 'pro',
    name: 'Pro',
    rank: 1,
    description: 'Your local stack and your Mac.',
    modules: PRO_MODULES,
    features: ['maclean.deep_scan', 'maclean.clean'],
  },
  {
    key: 'max',
    name: 'Max',
    rank: 2,
    description: 'Every module, servers and cloud included.',
    modules: [...MODULE_IDS],
    features: [...FEATURE_IDS],
  },
];

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const force = process.argv.includes('--force');
const prisma = createPrisma(url);

for (const plan of PLANS) {
  const { key, ...data } = plan;
  const row = await prisma.plan.upsert({
    where: { key },
    create: plan,
    update: force ? data : {},
  });
  console.log(
    `${row.key.padEnd(6)} rank ${String(row.rank)}  ${String(row.modules.length)} modules  ${row.id}`,
  );
}
await prisma.$disconnect();

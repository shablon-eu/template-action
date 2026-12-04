import { ApiError } from './api.js';

/** Parse the `pinEnvironments` input: slugs or ids separated by commas or newlines. */
export function parseEnvironments(input) {
  return [...new Set(input.split(/[,\n]/).map((s) => s.trim()).filter(Boolean))];
}

function findEnvironment(delivery, environment) {
  const found = delivery.environments.find((e) => e.slug === environment || e.id === environment);
  if (!found) {
    const available = delivery.environments.map((e) => e.slug).join(', ') || 'none';
    throw new Error(
      `Environment "${environment}" (\`pinEnvironments\` input) does not exist or the API key may not use it. Available: ${available}.`,
    );
  }
  return found;
}

/**
 * Fail on an unknown environment before anything is synced. The API only lists
 * environments per template, so this is skipped while there are no templates.
 *
 * @param {import('./api.js').ShablonClient} client
 * @param {string[]} environments
 */
export async function checkEnvironments(client, environments) {
  const template = await client.findAny();
  if (!template) return;
  const delivery = await client.getDelivery(template.id);
  for (const environment of environments) findEnvironment(delivery, environment);
}

/**
 * Pin a template to its active version in each environment.
 *
 * @param {import('./api.js').ShablonClient} client
 * @param {string} id
 * @param {string[]} environments
 * @param {{ snippet?: boolean }} [options]
 * @returns {Promise<{ note: string, warning?: string }>}
 */
export async function pinTemplate(client, id, environments, { snippet = false } = {}) {
  const delivery = await client.getDelivery(id);
  const version = delivery.activeVersion;
  if (version === null || version === undefined) throw new Error(`Template ${id} has no active version to pin.`);

  for (const environment of environments) {
    if (findEnvironment(delivery, environment).pinnedVersion === version) continue;
    try {
      await client.pinVersion(id, environment, version);
    } catch (err) {
      // The API may refuse delivery settings for snippets; that shouldn't fail a release.
      if (!snippet || !(err instanceof ApiError) || err.status !== 400) throw err;
      return { note: 'not pinned', warning: `Snippet could not be pinned in "${environment}": ${err.message}` };
    }
  }
  return { note: `pinned to version ${version} in ${environments.join(', ')}` };
}

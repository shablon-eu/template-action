import path from 'node:path';
import * as core from '@actions/core';
import { ShablonClient, ApiError } from './api.js';
import { TemplateError } from './errors.js';
import { SLUG_MODES, loadTemplates, toTemplateError } from './templates.js';
import { checkEnvironments, parseEnvironments, pinTemplate } from './pin.js';
import { PRUNE_MODES, syncDefinition } from './sync.js';

export async function run() {
  const apiKey = core.getInput('apiKey', { required: true });
  core.setSecret(apiKey);
  const basePathInput = core.getInput('basePath', { required: true });
  const apiUrl = core.getInput('apiUrl') || 'https://api.shablon.eu';
  const dryRun = core.getBooleanInput('dryRun');
  const prune = core.getInput('prune') || 'disable';
  if (!PRUNE_MODES.includes(prune)) {
    core.setFailed(`Invalid \`prune\` input "${prune}". Use one of: ${PRUNE_MODES.join(', ')}.`);
    return;
  }
  const slugFrom = core.getInput('slugFrom') || 'file';
  if (!SLUG_MODES.includes(slugFrom)) {
    core.setFailed(`Invalid \`slugFrom\` input "${slugFrom}". Use one of: ${SLUG_MODES.join(', ')}.`);
    return;
  }
  const pinEnvironments = parseEnvironments(core.getInput('pinEnvironments'));

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const basePath = path.resolve(workspace, basePathInput);

  core.info(`Looking for templates in ${basePath}${dryRun ? ' (dry run)' : ''}`);

  let loaded;
  try {
    loaded = await loadTemplates(basePath, { slugFrom });
  } catch (err) {
    const e = toTemplateError(err);
    core.setFailed(e.message);
    return;
  }

  const { templates, errors: validationErrors, warnings } = loaded;
  for (const warning of warnings) annotate(warning, workspace, 'warning');

  if (templates.length === 0 && validationErrors.length === 0) {
    core.setFailed(`No templates found in ${basePathInput}. Expected files like \`<slug>.mjml\` (optionally with \`<slug>.yaml\`).`);
    return;
  }

  // Validate everything up front: if any template is invalid, don't push anything.
  if (validationErrors.length > 0) {
    for (const err of validationErrors) annotate(err, workspace);
    await writeSummary([], validationErrors, workspace, dryRun);
    core.setFailed(
      `${validationErrors.length} template${validationErrors.length === 1 ? ' is' : 's are'} invalid, nothing was synced. See the annotations above for details.`,
    );
    return;
  }

  const describeTemplate = (t) => (t.variants ? `${t.slug} (${t.variants.map((v) => v.key).join(', ')})` : t.slug);
  core.info(`Found ${templates.length} template${templates.length === 1 ? '' : 's'}: ${templates.map(describeTemplate).join(', ')}`);

  const client = new ShablonClient({ apiKey, apiUrl });
  if (pinEnvironments.length > 0) {
    try {
      await checkEnvironments(client, pinEnvironments);
    } catch (err) {
      core.setFailed(`Nothing was synced: ${err.message}`);
      return;
    }
  }

  const results = [];
  const syncErrors = [];
  const toPin = [];

  for (const template of templates) {
    try {
      for (const result of await syncDefinition(client, template, { dryRun, prune })) {
        results.push(result);
        if (!result.orphan) toPin.push({ template, result });
        const detail = [result.changed.join(', '), result.note].filter(Boolean).join('; ');
        const verb = dryRun && result.action !== 'unchanged' && result.action !== 'orphaned' ? 'would be ' : '';
        core.info(`${icon(result.action)} ${result.slug}: ${verb}${result.action}${detail ? ` (${detail})` : ''}`);
        if (result.warning) {
          annotate(new TemplateError(result.warning, { slug: template.slug, file: template.configFile }), workspace, 'warning');
        }
      }
    } catch (err) {
      const e = withTemplate(err, template);
      syncErrors.push(e);
      annotate(e, workspace);
      // An invalid key will fail every request; stop early instead of spamming.
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) break;
    }
  }

  // Pin only once everything is synced, so a failed run doesn't release half of the templates.
  const pinErrors = [];
  if (pinEnvironments.length > 0) {
    const where = pinEnvironments.join(', ');
    if (syncErrors.length > 0) {
      core.warning(`No versions were pinned in ${where}, because not all templates could be synced.`);
    } else if (dryRun) {
      core.info(`📌 ${toPin.length} template${toPin.length === 1 ? '' : 's'} would be pinned to the synced version in ${where}`);
    } else {
      for (const { template, result } of toPin) {
        try {
          const { note, warning } = await pinTemplate(client, result.id, pinEnvironments, { snippet: template.payload?.snippet });
          result.note = [result.note, note].filter(Boolean).join('; ');
          core.info(`📌 ${result.slug}: ${note}`);
          if (warning) annotate(withTemplate(new Error(warning), template), workspace, 'warning');
        } catch (err) {
          const e = withTemplate(err, template);
          pinErrors.push(e);
          annotate(e, workspace);
        }
      }
    }
  }

  const count = (action) => results.filter((r) => r.action === action).map((r) => r.slug);
  core.setOutput('created', JSON.stringify(count('created')));
  core.setOutput('updated', JSON.stringify(count('updated')));
  core.setOutput('unchanged', JSON.stringify(count('unchanged')));
  core.setOutput('disabled', JSON.stringify(count('disabled')));
  core.setOutput('deleted', JSON.stringify(count('deleted')));

  await writeSummary(results, [...syncErrors, ...pinErrors], workspace, dryRun);

  if (syncErrors.length > 0) {
    core.setFailed(`Failed to sync ${syncErrors.length} of ${templates.length} templates. See the annotations above for details.`);
  } else if (pinErrors.length > 0) {
    core.setFailed(`All templates were synced, but ${pinErrors.length} of ${toPin.length} could not be pinned. See the annotations above for details.`);
  }
}

/** Tie an error to the template it happened for. */
function withTemplate(err, template) {
  if (err instanceof TemplateError) return err;
  return new TemplateError(String(err?.message ?? err), {
    slug: template.slug,
    file: template.configFile ?? template.mjmlFile,
  });
}

function icon(action) {
  return { created: '➕', updated: '🔄', unchanged: '✔️', disabled: '⏸️', deleted: '🗑️', orphaned: '⚠️' }[action] ?? '•';
}

function relative(file, workspace) {
  return file ? path.relative(workspace, file).split(path.sep).join('/') : undefined;
}

/** Emit an `::error` (or `::warning`) annotation that GitHub shows inline on the file. */
function annotate(err, workspace, level = 'error') {
  const file = relative(err.file, workspace);
  core[level](err.message, {
    title: err.slug ? `Shablon template "${err.slug}"` : 'Shablon template',
    file,
    startLine: err.line ?? (file ? 1 : undefined),
    startColumn: err.column,
  });
}

async function writeSummary(results, errors, workspace, dryRun) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    const summary = core.summary.addHeading(`Shablon templates${dryRun ? ' (dry run)' : ''}`, 2);

    if (results.length > 0) {
      summary.addTable([
        [
          { data: 'Template', header: true },
          { data: 'Result', header: true },
          { data: 'Details', header: true },
          { data: 'Id', header: true },
        ],
        ...results.map((r) => [
          `<code>${escape(r.slug)}</code>`,
          `${icon(r.action)} ${r.action}`,
          escape([r.changed.join(', '), r.note].filter(Boolean).join('; ') || '–'),
          escape(r.id),
        ]),
      ]);
    }

    if (errors.length > 0) {
      summary.addHeading(`❌ ${errors.length} error${errors.length === 1 ? '' : 's'}`, 3);
      summary.addTable([
        [
          { data: 'Template', header: true },
          { data: 'File', header: true },
          { data: 'Error', header: true },
        ],
        ...errors.map((e) => [
          e.slug ? `<code>${escape(e.slug)}</code>` : '–',
          escape(`${relative(e.file, workspace) ?? '–'}${e.line ? `:${e.line}` : ''}`),
          escape(e.message),
        ]),
      ]);
    }

    await summary.write();
  } catch (err) {
    core.warning(`Could not write job summary: ${err.message}`);
  }
}

function escape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

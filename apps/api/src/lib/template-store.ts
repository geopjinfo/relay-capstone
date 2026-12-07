import { readdirSync, readFileSync } from 'node:fs';
import { TemplateManifest } from '@relay/contract';

/** One checked-in template as the api serves it (REQ-340, REQ-341). */
export interface StoredTemplate {
  readonly manifest: TemplateManifest;
  /** The derived `thumbnail.svg`, as read. */
  readonly thumbnail: string;
}

/** The templates loaded at startup, in id order. Read-only: templates change with a deploy. */
export interface TemplateStore {
  list(): readonly StoredTemplate[];
  get(id: string): StoredTemplate | undefined;
}

export function templateStoreOf(templates: readonly StoredTemplate[]): TemplateStore {
  const sorted = [...templates].sort((a, b) =>
    a.manifest.id < b.manifest.id ? -1 : a.manifest.id > b.manifest.id ? 1 : 0,
  );
  const byId = new Map(sorted.map((t) => [t.manifest.id, t]));
  return { list: () => sorted, get: (id) => byId.get(id) };
}

/**
 * Reads every `templates/<id>/manifest.json` and its thumbnail. A manifest that doesn't parse, or
 * whose id isn't its directory's name, stops the api: a broken template is a bad deploy.
 */
export function loadTemplates(dir: URL): TemplateStore {
  const ids = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  return templateStoreOf(
    ids.map((id) => {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(new URL(`${id}/manifest.json`, dir), 'utf8'));
      } catch (err) {
        throw new Error(`template ${id}: manifest.json can't be read`, { cause: err });
      }
      const parsed = TemplateManifest.safeParse(raw);
      if (!parsed.success) {
        throw new Error(`template ${id}: manifest.json is invalid: ${parsed.error.message}`);
      }
      if (parsed.data.id !== id) {
        throw new Error(
          `template ${id}: manifest id ${parsed.data.id} doesn't match its directory`,
        );
      }
      return {
        manifest: parsed.data,
        thumbnail: readFileSync(new URL(`${id}/thumbnail.svg`, dir), 'utf8'),
      };
    }),
  );
}

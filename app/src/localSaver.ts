import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { screensaverSchema, type Screensaver } from '../../src/data/schema';
import { parseJellyfinLink } from '../../src/data/jellyfin';
import { localConfigSchema, type LocalConfig } from './config';

export const emptyScreensaver = (): Screensaver => ({ enabled: false, idleMinutes: 1, muted: true, sources: [] });
/** Единовременный перенос старой локальной копии. Сеть и веб-админка здесь не участвуют. */
export function initialLocalSaver(cfg: LocalConfig, cachePath: string): { settings: Screensaver; origin: 'local' | 'cache' | 'empty' } {
  if (cfg.screensaver) return { settings: cfg.screensaver, origin: 'local' };
  try { return { settings: screensaverSchema.parse(JSON.parse(readFileSync(cachePath, 'utf8'))), origin: 'cache' }; }
  catch { return { settings: emptyScreensaver(), origin: 'empty' }; }
}
const formSchema = z.object({
  internalUrl: z.string().trim().min(1), externalUrl: z.string().trim(), user: z.string().trim().min(1), password: z.string(),
  links: z.string(), enabled: z.boolean(), idleMinutes: z.number().int().min(1).max(60), muted: z.boolean(),
});
function serverBase(text: string): string {
  const url = new URL(text);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('base');
  // Вставленный адрес страницы видео не является базовым адресом сервера.
  if (/\/(web|Items|Videos)(\/|$)/i.test(url.pathname)) throw Error('base');
  return url.href.replace(/\/+$/, '');
}
export type SaverSaveResult = { ok: true; config: LocalConfig } | { ok: false; error: string };
export function parseSaverForm(raw: unknown, current: LocalConfig): SaverSaveResult {
  const parsed = formSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: 'Проверьте поля: адрес, пользователь и время простоя от 1 до 60 минут.' };
  const f = parsed.data;
  let internalUrl: string, externalUrl: string | undefined;
  try { internalUrl = serverBase(f.internalUrl); externalUrl = f.externalUrl ? serverBase(f.externalUrl) : undefined; }
  catch { return { ok: false, error: 'В адресах Jellyfin нужен адрес сервера http://… или https://…, без страницы видео, ключа и пароля.' }; }
  const bases = [internalUrl, externalUrl].filter(Boolean) as string[];
  const ids: string[] = [];
  const lines = f.links.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const value = lines[i];
    if (!/^[0-9a-f]{32}$/i.test(value)) {
      let url: URL;
      try { url = new URL(value); if (!['http:', 'https:'].includes(url.protocol)) throw Error(); }
      catch { return { ok: false, error: `Строка ${i + 1}: вставьте полную ссылку на видео, плейлист или библиотеку Jellyfin.` }; }
      if (!bases.some(base => { const b = new URL(base); return url.origin === b.origin && (b.pathname === '/' || url.pathname.startsWith(b.pathname + '/')); })) {
        return { ok: false, error: `Строка ${i + 1}: ссылка относится к другому серверу. Укажите его в адресах Jellyfin выше.` };
      }
    }
    const id = parseJellyfinLink(value);
    if (!id) return { ok: false, error: `Строка ${i + 1}: в ссылке не найден ID видео, плейлиста или библиотеки.` };
    if (!ids.includes(id)) ids.push(id);
  }
  if (!ids.length && f.enabled) return { ok: false, error: 'Для автоматической заставки добавьте хотя бы одну ссылку.' };
  const screensaver = { enabled: f.enabled, idleMinutes: f.idleMinutes, muted: f.muted, sources: ids.map(itemId => ({ itemId })) };
  const jellyfin = { internalUrl, externalUrl, user: f.user, password: f.password || current.jellyfin?.password || '' };
  return { ok: true, config: localConfigSchema.parse({ ...current, jellyfin, screensaver }) };
}
/** В renderer возвращаются только публичные поля; сохранённый пароль никогда не покидает main process. */
export function saverFormState(cfg: LocalConfig) {
  const { internalUrl = '', externalUrl = '', user = '' } = cfg.jellyfin ?? {};
  const settings = cfg.screensaver ?? emptyScreensaver();
  const base = (externalUrl || internalUrl).replace(/\/+$/, '');
  const links = settings.sources.map(s => base ? `${base}/web/#/details?id=${s.itemId}` : s.itemId).join('\n');
  return { internalUrl, externalUrl, user, hasPassword: Boolean(cfg.jellyfin?.password), links, ...settings };
}
export type SaverFormState = ReturnType<typeof saverFormState>;

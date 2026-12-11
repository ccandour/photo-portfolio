import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AlbumMetadata } from '$lib/types';
import { PHOTOS_DIR, RESPONSIVE_DIR, SUPPORTED_EXTENSIONS, TRASH_DIR } from './config';
import { sortByOrder } from './photos';
import { deleteVariants, generateVariants, renameVariants, storeOriginal, validateImage } from './images';
import { exists, isValidPhotoFilename, isValidSlug, readJson, safeJoin, sanitizePhotoFilename, writeJson } from './storage';

export const MAX_UPLOAD_BYTES = 60 * 1024 * 1024;
const DATE_RE = /^(0[1-9]|[12]\d|3[01])\.(0[1-9]|1[0-2])\.\d{4}$/;

export class AlbumError extends Error {}

export interface AdminAlbum {
    id: string;
    metadata: AlbumMetadata;
    photos: string[];
}

// Serialise writes per album so concurrent uploads can't clobber metadata.json
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(albumId: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(albumId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(albumId, next);
    next.finally(() => { if (locks.get(albumId) === next) locks.delete(albumId); }).catch(() => {});
    return next;
}

function albumDir(albumId: string): string {
    if (!isValidSlug(albumId)) throw new AlbumError('Invalid album id');
    return safeJoin(PHOTOS_DIR, albumId);
}

function photoPath(albumId: string, filename: string): string {
    if (!isValidPhotoFilename(filename)) throw new AlbumError('Invalid photo filename');
    return safeJoin(albumDir(albumId), filename);
}

export function parseMetadata(input: Record<string, unknown>): Omit<AlbumMetadata, 'order'> {
    const str = (key: string, max: number, required = true) => {
        const value = typeof input[key] === 'string' ? (input[key] as string).trim() : '';
        if (required && !value) throw new AlbumError(`${key} is required`);
        if (value.length > max) throw new AlbumError(`${key} is too long (max ${max})`);
        return value;
    };
    const metadata = {
        title: str('title', 120),
        location: str('location', 60),
        date: str('date', 10),
        description: str('description', 2000, false)
    };
    if (!DATE_RE.test(metadata.date)) throw new AlbumError('date must be DD.MM.YYYY');
    if (/[/@?#\\]/.test(metadata.location)) throw new AlbumError('location cannot contain / @ ? # \\ (it is used in the album URL)');
    return metadata;
}

async function listPhotoFiles(dir: string): Promise<string[]> {
    return (await fs.readdir(dir)).filter(f => SUPPORTED_EXTENSIONS.includes(path.extname(f).toLowerCase()));
}

async function readMetadata(albumId: string): Promise<AlbumMetadata> {
    return readJson<AlbumMetadata>(path.join(albumDir(albumId), 'metadata.json'));
}

async function writeMetadata(albumId: string, metadata: AlbumMetadata): Promise<void> {
    // Album metadata is small and edited rarely; the trash covers recovery, so no per-edit backups
    await writeJson(path.join(albumDir(albumId), 'metadata.json'), metadata, { withBackup: false });
}

export async function getAlbum(albumId: string): Promise<AdminAlbum | null> {
    const dir = albumDir(albumId);
    if (!(await exists(path.join(dir, 'metadata.json')))) return null;
    const metadata = await readMetadata(albumId);
    return { id: albumId, metadata, photos: sortByOrder(await listPhotoFiles(dir), metadata.order) };
}

export async function listAlbums(): Promise<AdminAlbum[]> {
    await fs.mkdir(PHOTOS_DIR, { recursive: true });
    const dirs = (await fs.readdir(PHOTOS_DIR, { withFileTypes: true }))
        .filter(d => d.isDirectory() && isValidSlug(d.name))
        .map(d => d.name);

    const albums: AdminAlbum[] = [];
    for (const id of dirs) {
        try {
            const album = await getAlbum(id);
            if (album) albums.push(album);
        } catch (e) {
            console.error(`Admin: could not read album ${id}:`, e);
        }
    }
    const time = (d: string) => new Date(d.split('.').reverse().join('-')).getTime();
    return albums.sort((a, b) => time(b.metadata.date) - time(a.metadata.date));
}

export async function createAlbum(albumId: string, metadata: Omit<AlbumMetadata, 'order'>): Promise<void> {
    const dir = albumDir(albumId);
    if (await exists(dir)) throw new AlbumError(`Album folder "${albumId}" already exists`);
    await fs.mkdir(dir, { recursive: true });
    await writeMetadata(albumId, { ...metadata, order: [] });
}

export function updateMetadata(albumId: string, metadata: Omit<AlbumMetadata, 'order'>): Promise<void> {
    return withLock(albumId, async () => {
        const current = await readMetadata(albumId);
        await writeMetadata(albumId, { ...metadata, order: current.order ?? [] });
    });
}

export function setOrder(albumId: string, order: unknown): Promise<void> {
    return withLock(albumId, async () => {
        const files = await listPhotoFiles(albumDir(albumId));
        if (!Array.isArray(order) || order.length !== files.length ||
            new Set(order).size !== order.length || !order.every(f => typeof f === 'string' && files.includes(f))) {
            throw new AlbumError('Order is out of date — reload the page and try again');
        }
        const metadata = await readMetadata(albumId);
        await writeMetadata(albumId, { ...metadata, order: order as string[] });
    });
}

export function addPhoto(albumId: string, file: { name: string; buffer: Buffer }, { overwrite = false } = {}): Promise<string> {
    return withLock(albumId, async () => {
        const { buffer } = file;
        if (!(await getAlbum(albumId))) throw new AlbumError('Album not found');
        if (buffer.length === 0) throw new AlbumError('Empty file');
        if (buffer.length > MAX_UPLOAD_BYTES) throw new AlbumError(`File too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB)`);

        let info;
        try {
            info = await validateImage(buffer);
        } catch {
            throw new AlbumError(`${file.name}: not a valid JPEG, PNG or WebP image`);
        }

        // Extension follows the real format, not whatever the uploaded name claimed
        const ext = info.format === 'jpeg' ? '.jpg' : `.${info.format}`;
        const safe = sanitizePhotoFilename(file.name.replace(/\.[^/.]+$/, '') + ext);
        if (!safe) throw new AlbumError(`${file.name}: cannot derive a safe filename — rename it (letters, digits, - and _)`);

        const dest = photoPath(albumId, safe);
        const replacing = await exists(dest);
        if (replacing && !overwrite) throw new AlbumError(`${safe} already exists in this album (tick "replace existing" to overwrite)`);

        if (replacing) {
            await moveToTrash(dest, `${albumId}-${safe}`);
            await deleteVariants(albumId, safe);
        }
        await storeOriginal(buffer, dest);
        await generateVariants(dest, albumId, safe, { force: true });

        const metadata = await readMetadata(albumId);
        const order = metadata.order ?? sortByOrder(await listPhotoFiles(albumDir(albumId)));
        if (!order.includes(safe)) order.push(safe);
        await writeMetadata(albumId, { ...metadata, order });
        return safe;
    });
}

async function moveToTrash(source: string, label: string): Promise<void> {
    await fs.mkdir(TRASH_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fs.rename(source, path.join(TRASH_DIR, `${stamp}_${label}`));
}

export function deletePhoto(albumId: string, filename: string): Promise<void> {
    return withLock(albumId, async () => {
        const target = photoPath(albumId, filename);
        if (!(await exists(target))) throw new AlbumError('Photo not found');
        await moveToTrash(target, `${albumId}-${filename}`);
        await deleteVariants(albumId, filename);

        const metadata = await readMetadata(albumId);
        await writeMetadata(albumId, { ...metadata, order: (metadata.order ?? []).filter(f => f !== filename) });
    });
}

const MONO_SUFFIX = '_mono';
const MONO_SUFFIX_RE = /_mono$/i;

/** Public pages treat any filename containing "mono" as black & white. */
export function isMono(filename: string): boolean {
    return filename.toLowerCase().includes('mono');
}

/**
 * Marks/unmarks a photo as black & white by adding/removing a "_mono" suffix
 * (IMG_01.jpg <-> IMG_01_mono.jpg). Renames the original, its responsive sizes
 * and its entry in the saved order. Returns the new filename.
 */
export function setPhotoMono(albumId: string, filename: string, mono: boolean): Promise<string> {
    return withLock(albumId, async () => {
        const source = photoPath(albumId, filename);
        if (!(await exists(source))) throw new AlbumError('Photo not found');
        if (isMono(filename) === mono) throw new AlbumError(`${filename} is already ${mono ? 'marked' : 'not marked'} as mono`);

        const ext = path.extname(filename);
        const base = filename.slice(0, -ext.length);
        let renamed: string;
        if (mono) {
            renamed = `${base}${MONO_SUFFIX}${ext}`;
        } else {
            if (!MONO_SUFFIX_RE.test(base)) {
                throw new AlbumError(`${filename}: "mono" is part of the name, not a _mono suffix — rename the file manually`);
            }
            renamed = `${base.replace(MONO_SUFFIX_RE, '')}${ext}`;
        }

        const dest = photoPath(albumId, renamed);
        if (await exists(dest)) throw new AlbumError(`${renamed} already exists in this album`);

        await fs.rename(source, dest);
        await renameVariants(albumId, filename, renamed);

        const metadata = await readMetadata(albumId);
        const order = (metadata.order ?? []).map(f => (f === filename ? renamed : f));
        await writeMetadata(albumId, { ...metadata, order });
        return renamed;
    });
}

const PREFIX_RE = /^[A-Za-z0-9]{1,20}$/;

/**
 * Renames every photo to PREFIX_001, PREFIX_002… following `order`, keeping the
 * extension and the "_mono" suffix (a photo whose name contains "mono" elsewhere
 * gets "_mono" appended so it stays black & white). Saves the new order.
 * Returns how many files were renamed.
 */
export function renumberPhotos(albumId: string, order: unknown, prefix: unknown): Promise<number> {
    return withLock(albumId, async () => {
        if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
            throw new AlbumError('Prefix must be 1–20 letters or digits');
        }
        const dir = albumDir(albumId);
        const files = await listPhotoFiles(dir);
        if (!Array.isArray(order) || order.length !== files.length ||
            new Set(order).size !== order.length || !order.every(f => typeof f === 'string' && files.includes(f))) {
            throw new AlbumError('Photo list is out of date — reload the page and try again');
        }
        const current = order as string[];
        for (const f of current) if (!isValidPhotoFilename(f)) throw new AlbumError(`${f}: invalid filename, rename it manually first`);

        const width = Math.max(3, String(current.length).length);
        const targets = current.map((f, i) => {
            const ext = path.extname(f).toLowerCase();
            const mono = isMono(f) ? MONO_SUFFIX : '';
            return `${prefix}_${String(i + 1).padStart(width, '0')}${mono}${ext}`;
        });
        if (new Set(targets.map(t => t.toLowerCase())).size !== targets.length) {
            throw new AlbumError('Renumbering would produce duplicate filenames');
        }
        for (const t of targets) if (!isValidPhotoFilename(t)) throw new AlbumError(`${t}: invalid filename`);

        const changes = current.map((from, i) => ({ from, to: targets[i] })).filter(c => c.from !== c.to);

        // Two phases (old -> temp -> new) so e.g. FDC_002 -> FDC_001 never overwrites a file still waiting its turn
        const stamp = Date.now().toString(36);
        const steps = changes.map((c, i) => ({ ...c, tmp: `renumtmp-${stamp}-${i}${path.extname(c.from)}` }));
        const done: { from: string; to: string }[] = [];
        const renameOne = async (from: string, to: string) => {
            await fs.rename(path.join(dir, from), path.join(dir, to));
            await renameVariants(albumId, from, to);
            done.push({ from, to });
        };
        try {
            for (const s of steps) await renameOne(s.from, s.tmp);
            for (const s of steps) await renameOne(s.tmp, s.to);
        } catch (e) {
            // Roll back whatever was renamed so the album is left as it was
            for (const { from, to } of done.reverse()) {
                await fs.rename(path.join(dir, to), path.join(dir, from)).catch(() => {});
                await renameVariants(albumId, to, from).catch(() => {});
            }
            throw e;
        }

        const metadata = await readMetadata(albumId);
        await writeMetadata(albumId, { ...metadata, order: targets });
        return changes.length;
    });
}

export function deleteAlbum(albumId: string): Promise<void> {
    return withLock(albumId, async () => {
        const dir = albumDir(albumId);
        if (!(await exists(dir))) throw new AlbumError('Album not found');
        await moveToTrash(dir, albumId);
        await fs.rm(safeJoin(RESPONSIVE_DIR, albumId), { recursive: true, force: true });
    });
}

/** Rebuilds missing responsive variants, e.g. for photos that were added over FTP. */
export function regenerateVariants(albumId: string): Promise<number> {
    return withLock(albumId, async () => {
        const dir = albumDir(albumId);
        const files = (await listPhotoFiles(dir)).filter(isValidPhotoFilename);
        for (const file of files) await generateVariants(path.join(dir, file), albumId, file);
        return files.length;
    });
}

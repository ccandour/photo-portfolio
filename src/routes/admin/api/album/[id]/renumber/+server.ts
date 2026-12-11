import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { describeFsError } from '$lib/server/storage';
import { AlbumError, renumberPhotos } from '$lib/server/albums';

export const POST: RequestHandler = async ({ params, request }) => {
    let body: { order?: unknown; prefix?: unknown };
    try {
        body = await request.json();
    } catch {
        error(400, 'Invalid JSON');
    }
    try {
        const renamed = await renumberPhotos(params.id, body.order, body.prefix);
        return json({ ok: true, renamed });
    } catch (e) {
        if (e instanceof AlbumError) error(409, e.message);
        const fsError = describeFsError(e);
        if (fsError) error(500, fsError);
        throw e;
    }
};

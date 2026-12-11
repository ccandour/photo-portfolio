<script lang="ts">
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { move } from '$lib/admin/list';
  import type { ActionData, PageData } from './$types';

  export let data: PageData;
  export let form: ActionData;

  $: album = data.album;
  $: publicUrl = `/album/${album.metadata.location.toLowerCase()}@${album.metadata.date.replaceAll('.', '-').toLowerCase()}`;

  // --- ordering ---
  let photos: string[] = [];
  let orderDirty = false;
  let orderStatus = '';
  $: if (!orderDirty) photos = [...data.album.photos];

  let dragIndex: number | null = null;
  let overIndex: number | null = null;

  function reorder(from: number, to: number) {
    photos = move(photos, from, to);
    orderDirty = true;
    orderStatus = '';
  }

  // Natural order, so "IMG_2" comes before "IMG_10"
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  function sortByName() {
    const sorted = [...photos].sort(byName.compare);
    if (sorted.every((f, i) => f === photos[i])) {
      orderStatus = 'Already sorted by name';
      return;
    }
    photos = sorted;
    orderDirty = true;
    orderStatus = '';
  }

  function onDrop(index: number) {
    if (dragIndex !== null) reorder(dragIndex, index);
    dragIndex = overIndex = null;
  }

  async function saveOrder() {
    orderStatus = 'Saving…';
    const res = await fetch(`/admin/api/album/${album.id}/order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: photos })
    });
    if (res.ok) {
      orderStatus = 'Order saved';
      orderDirty = false;
      await invalidateAll();
    } else {
      orderStatus = (await res.json().catch(() => null))?.message ?? `Error ${res.status}`;
    }
  }

  function resetOrder() {
    orderDirty = false;
    orderStatus = '';
  }

  // --- renumbering (PREFIX_001, PREFIX_002… in the current order) ---
  // Prefix defaults to whatever comes before the first "_" / "-" of the first photo, until edited
  const detectPrefix = (filename?: string) => filename?.match(/^([A-Za-z0-9]+)[_-]/)?.[1] ?? '';
  let prefix = '';
  let prefixEdited = false;
  let renumbering = false;
  $: if (!prefixEdited) prefix = detectPrefix(photos[0]);
  $: prefixValid = /^[A-Za-z0-9]{1,20}$/.test(prefix);

  async function renumber() {
    const width = Math.max(3, String(photos.length).length);
    const example = `${prefix}_${'1'.padStart(width, '0')} … ${prefix}_${String(photos.length).padStart(width, '0')}`;
    if (!confirm(`Rename all ${photos.length} files to ${example} in the order shown${orderDirty ? ' (this also saves the order)' : ''}?\n\n_mono suffixes are kept. Public photo links will change.`)) return;

    renumbering = true;
    orderStatus = 'Renaming…';
    try {
      const res = await fetch(`/admin/api/album/${album.id}/renumber`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: photos, prefix })
      });
      const json = await res.json().catch(() => null);
      if (res.ok) {
        orderStatus = `Renamed ${json.renamed} file${json.renamed === 1 ? '' : 's'}`;
        orderDirty = false;
        await invalidateAll();
      } else {
        orderStatus = json?.message ?? `Error ${res.status}`;
      }
    } finally {
      renumbering = false;
    }
  }

  // --- uploads ---
  // Files go up in small chunks (see $lib/server/uploads.ts) so proxy body-size limits don't matter
  type Upload = { name: string; status: 'queued' | 'uploading' | 'processing' | 'done' | 'error'; message?: string };
  let uploads: Upload[] = [];
  let overwrite = false;
  let uploading = false;
  let dropActive = false;
  let fileInput: HTMLInputElement;

  async function api(path: string, init: RequestInit) {
    const res = await fetch(`/admin/api/album/${album.id}/uploads${path}`, init);
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const hint = res.status === 413 ? ' (request too large for the server/proxy)' : '';
      throw new Error(json?.message ?? `HTTP ${res.status}${hint}`);
    }
    return json;
  }

  async function uploadOne(file: File, i: number) {
    const { uploadId, chunkSize } = await api('', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: file.name, size: file.size, overwrite })
    });
    try {
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        const chunk = file.slice(offset, offset + chunkSize);
        const send = () => api(`/${uploadId}?offset=${offset}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunk
        });
        // One retry per chunk covers a flaky connection; the server rejects duplicates by offset
        await send().catch(send);
        uploads[i] = { ...uploads[i], message: `${Math.round(((offset + chunk.size) / file.size) * 100)}%` };
      }
      uploads[i] = { ...uploads[i], status: 'processing', message: 'generating sizes…' };
      return await api(`/${uploadId}`, { method: 'POST' });
    } catch (e) {
      api(`/${uploadId}`, { method: 'DELETE' }).catch(() => {});
      throw e;
    }
  }

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length || uploading) return;
    if (orderDirty && !confirm('You have unsaved order changes that will be lost. Continue?')) return;

    uploading = true;
    uploads = list.map(f => ({ name: f.name, status: 'queued' }));

    for (let i = 0; i < list.length; i++) {
      const file = list[i];
      if (file.size > data.maxUploadMb * 1024 * 1024) {
        uploads[i] = { ...uploads[i], status: 'error', message: `larger than ${data.maxUploadMb} MB` };
        continue;
      }
      uploads[i] = { ...uploads[i], status: 'uploading', message: '0%' };
      try {
        const { filename } = await uploadOne(file, i);
        uploads[i] = { ...uploads[i], status: 'done', message: filename !== file.name ? `saved as ${filename}` : '' };
      } catch (e) {
        uploads[i] = { ...uploads[i], status: 'error', message: e instanceof Error ? e.message : 'network error' };
      }
    }

    uploading = false;
    orderDirty = false;
    if (fileInput) fileInput.value = '';
    await invalidateAll();
  }

  function thumb(filename: string) {
    return `/responsive/${album.id}/${filename.replace(/\.[^/.]+$/, '')}-400w.jpg`;
  }

  function thumbFallback(e: Event, filename: string) {
    const img = e.currentTarget as HTMLImageElement;
    if (img.dataset.fallback) return;
    img.dataset.fallback = '1';
    img.src = `/photos/${album.id}/${filename}`;
  }

  // Same rule as the public pages: "mono" anywhere in the filename = black & white
  const isMono = (filename: string) => filename.toLowerCase().includes('mono');
  // Only a trailing _mono can be removed automatically
  const canUnmarkMono = (filename: string) => /_mono\.[^.]+$/i.test(filename);

  const icons = { queued: '·', uploading: '↑', processing: '⚙', done: '✓', error: '✕' };

  let deleteConfirm = '';
</script>

<svelte:head><title>Admin · {album.metadata.location}</title></svelte:head>

<div class="row">
  <a class="btn small" href="/admin">← Albums</a>
  <h1 style="margin: 0">{album.metadata.location} <span class="muted">{album.metadata.date}</span></h1>
  <span class="spacer"></span>
  <a class="btn small" href={publicUrl} target="_blank" rel="noopener">Open public page ↗</a>
</div>
<p class="muted">Folder: <code>{album.id}</code> · {photos.length} photos</p>

{#if form?.error}<div class="message error">{form.error}</div>{/if}
{#if form && 'ok' in form && form.ok}<div class="message ok">{form.ok}</div>{/if}

<h2>Add photos</h2>
<div
  class="panel dropzone"
  class:active={dropActive}
  role="region"
  aria-label="Upload photos"
  on:dragover|preventDefault={(e) => { if (e.dataTransfer?.types.includes('Files')) dropActive = true; }}
  on:dragleave={() => (dropActive = false)}
  on:drop|preventDefault={(e) => { dropActive = false; if (e.dataTransfer?.files.length) uploadFiles(e.dataTransfer.files); }}
>
  <p>Drop JPEG / PNG / WebP files here or</p>
  <input bind:this={fileInput} type="file" multiple accept="image/jpeg,image/png,image/webp" disabled={uploading}
    on:change={(e) => e.currentTarget.files && uploadFiles(e.currentTarget.files)} />
  <p class="row" style="justify-content: center">
    <label style="margin: 0; display: flex; gap: 0.4rem; align-items: center">
      <input type="checkbox" bind:checked={overwrite} disabled={uploading} /> replace existing files with the same name
    </label>
  </p>
  <p class="muted">Filename = photo title on the site. Include "mono" in the name for black &amp; white, or use the B&amp;W button on a photo afterwards. Responsive sizes are generated automatically.</p>
  {#if uploads.length}
    <ul class="upload-list">
      {#each uploads as u}
        <li>{icons[u.status]} {u.name} {#if u.message}<span class="muted">— {u.message}</span>{/if}</li>
      {/each}
    </ul>
  {/if}
</div>

<h2>Photos <span class="muted">— drag to reorder</span></h2>
{#if photos.length || orderDirty || orderStatus}
  <div class="row" style="margin-bottom: 1rem">
    {#if photos.length > 1}
      <button class="btn" on:click={sortByName} disabled={renumbering}>Sort by name</button>
    {/if}
    {#if photos.length}
      <label class="muted" for="prefix" style="margin: 0">Prefix</label>
      <input id="prefix" type="text" bind:value={prefix} on:input={() => (prefixEdited = true)}
        maxlength="20" style="width: 6rem; margin: 0" disabled={renumbering} />
      <button class="btn" on:click={renumber} disabled={!prefixValid || renumbering}
        title="Rename files to PREFIX_001, PREFIX_002… in the order shown (keeps _mono)">Renumber files</button>
    {/if}
    {#if orderDirty}
      <button class="btn primary" on:click={saveOrder}>Save order</button>
      <button class="btn" on:click={resetOrder}>Undo</button>
    {/if}
    <span class="muted">{orderStatus}</span>
  </div>
{/if}

<div class="photo-grid">
  {#each photos as filename, i (filename)}
    <div
      class="photo-tile"
      class:dragging={dragIndex === i}
      class:over={overIndex === i && dragIndex !== i}
      draggable="true"
      role="listitem"
      on:dragstart={() => (dragIndex = i)}
      on:dragend={() => (dragIndex = overIndex = null)}
      on:dragover|preventDefault={() => { if (dragIndex !== null) overIndex = i; }}
      on:drop|preventDefault={() => onDrop(i)}
    >
      <span class="index">{i + 1}</span>
      <img src={thumb(filename)} alt={filename} loading="lazy" on:error={(e) => thumbFallback(e, filename)} />
      <div class="caption">{filename}</div>
      <div class="tools">
        <button class="btn small" title="Move earlier" disabled={i === 0} on:click={() => reorder(i, i - 1)}>←</button>
        <button class="btn small" title="Move later" disabled={i === photos.length - 1} on:click={() => reorder(i, i + 1)}>→</button>
        <form method="POST" action="?/setMono" use:enhance={({ cancel }) => {
          if (orderDirty) {
            alert('Save or undo the order changes first.');
            cancel();
          }
        }}>
          <input type="hidden" name="filename" value={filename} />
          <input type="hidden" name="mono" value={String(!isMono(filename))} />
          <button
            class="btn small"
            class:primary={isMono(filename)}
            disabled={isMono(filename) && !canUnmarkMono(filename)}
            title={isMono(filename)
              ? (canUnmarkMono(filename) ? 'Black & white — click to remove the _mono suffix' : '"mono" is part of the name — rename the file manually to unmark')
              : 'Mark as black & white (renames the file to …_mono)'}
          >B&amp;W</button>
        </form>
        <span class="spacer"></span>
        <form method="POST" action="?/deletePhoto" use:enhance={({ cancel }) => {
          if (orderDirty || !confirm(`Delete ${filename}? It will be moved to the trash folder.`)) {
            if (orderDirty) alert('Save or undo the order changes first.');
            cancel();
          }
        }}>
          <input type="hidden" name="filename" value={filename} />
          <button class="btn small danger" title="Delete">✕</button>
        </form>
      </div>
    </div>
  {:else}
    <p class="muted">No photos yet — the album stays hidden on the site until it has at least one.</p>
  {/each}
</div>

<h2>Album details</h2>
<form method="POST" action="?/metadata" class="panel" use:enhance={() => async ({ update }) => update({ reset: false })}>
  <div class="grid-2">
    <div>
      <label for="location">Location <span class="muted">(changing it or the date changes the public URL)</span></label>
      <input id="location" name="location" type="text" required value={album.metadata.location} />
    </div>
    <div>
      <label for="date">Date (DD.MM.YYYY)</label>
      <input id="date" name="date" type="text" required pattern={'\\d{2}\\.\\d{2}\\.\\d{4}'} value={album.metadata.date} />
    </div>
  </div>
  <label for="title">Title</label>
  <input id="title" name="title" type="text" required value={album.metadata.title} />
  <label for="description">Description</label>
  <textarea id="description" name="description">{album.metadata.description}</textarea>
  <button class="btn primary" type="submit">Save details</button>
</form>

<h2>Maintenance</h2>
<div class="panel">
  <form method="POST" action="?/regenerate" use:enhance class="row">
    <button class="btn" type="submit">Generate missing sizes</button>
    <span class="muted">Use after copying photos into the folder by FTP.</span>
  </form>
</div>

<h2>Danger zone</h2>
<form method="POST" action="?/deleteAlbum" class="panel" use:enhance>
  <p class="muted">Moves the whole album folder to <code>photos/.trash</code> and removes its generated sizes.</p>
  <label for="confirm">Type <code>{album.id}</code> to confirm</label>
  <input id="confirm" name="confirm" type="text" bind:value={deleteConfirm} autocomplete="off" />
  <button class="btn danger" type="submit" disabled={deleteConfirm !== album.id}>Delete album</button>
</form>

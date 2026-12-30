#!/usr/bin/env node
/* Uploads that finish, or fail, after the reader has left their gallery. */

import assert from 'node:assert/strict';
import test from 'node:test';

import { GALLERY_LIMITS, Gallery, GalleryStore, GalleryStoreError } from '../assets/js/gallery.js';

globalThis.document = { querySelector: () => null };

/* A lost completion must fail the run, not hang it. */
const LIMITED = { timeout: 5000 };
const PREPARED = { mime: 'image/webp', width: 1, height: 1, bytes: 1, blob: new Blob(['x']) };
const png = (name) => ({ name, type: 'image/png' });
const chapter = (number) => ({ number, title: `Chapter ${number}` });
const settle = () => new Promise((resolve) => setImmediate(resolve));

class MemoryStore {
  constructor(records = []) {
    this.records = records;
  }

  async listByChapter(number) {
    return this.records.filter((record) => record.chapter === number);
  }

  async add(record) {
    const id = this.records.length + 1;
    this.records.push({ ...record, id });
    return id;
  }
}

/* The real mount/unmount lifecycle, with only the DOM building stubbed. */
function createHarness(store) {
  const decodes = [];
  const gallery = new Gallery(null, {
    store,
    prepareImageFn: () => new Promise((resolve, reject) => {
      decodes.push({ finish: () => resolve(PREPARED), fail: reject });
    })
  });
  const log = { statuses: [], notices: [], renders: [] };
  gallery.ensureDialogs = () => {};
  gallery.renderShell = () => {};
  gallery.bindHost = () => {};
  gallery.renderUserSection = () => log.renders.push(gallery.artworks.length);
  gallery.setStatus = (message, { error = false } = {}) => log.statuses.push({ message, error });
  gallery.showNotice = (number, message) => {
    log.notices.push({ number, message });
    gallery.notice = { chapter: number, node: { remove() {} } };
  };
  return { gallery, decodes, log, open: (number) => gallery.mount({}, chapter(number)) };
}

function filled(number, count) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    chapter: number,
    createdAt: new Date(index).toISOString()
  }));
}

test('returning to a chapter mid-upload shows the image once it is saved', LIMITED, async () => {
  const { gallery, decodes, log, open } = createHarness(new MemoryStore());
  await open(3);
  const upload = gallery.handleFiles([png('one.png')]);
  await open(4);
  assert.equal(gallery.busy, false, 'another chapter stays usable');
  await open(3);
  assert.equal(gallery.busy, true, 'the returning gallery is still uploading');
  assert.equal(gallery.artworks.length, 0);

  decodes[0].finish();
  await upload;
  assert.equal(gallery.artworks.length, 1);
  assert.equal(log.renders.at(-1), 1);
  assert.deepEqual(log.statuses.at(-1), { message: 'Added 1 image.', error: false });
  assert.equal(gallery.busy, false);
  assert.deepEqual(log.notices, []);
});

test('leaving and returning cannot start a second batch past the limit', LIMITED, async () => {
  const store = new MemoryStore(filled(3, GALLERY_LIMITS.maxPerChapter - 1));
  const { gallery, decodes, log, open } = createHarness(store);
  await open(3);
  const upload = gallery.handleFiles([png('sixty.png')]);
  gallery.unmount();
  await open(3);

  await gallery.handleFiles([png('sixty-one.png')]);
  assert.equal(decodes.length, 1, 'the second batch is refused while the first is running');

  decodes[0].finish();
  await upload;
  assert.equal(gallery.artworks.length, GALLERY_LIMITS.maxPerChapter);
  await gallery.handleFiles([png('sixty-one.png')]);
  assert.equal(decodes.length, 1);
  assert.equal(store.records.length, GALLERY_LIMITS.maxPerChapter);
  assert.match(log.statuses.at(-1).message, /already holds its limit/);
});

test('a failure after leaving is reported at once and again on return', LIMITED, async () => {
  const { gallery, decodes, log, open } = createHarness(new MemoryStore());
  await open(3);
  const upload = gallery.handleFiles([png('broken.png')]);
  await open(4);
  log.statuses.length = 0;
  decodes[0].fail(new Error('The image could not be decoded.'));
  await upload;

  assert.equal(log.notices.length, 1);
  assert.equal(log.notices[0].number, 3);
  assert.match(log.notices[0].message, /broken\.png.*could not be decoded/);
  assert.deepEqual(log.statuses, [], 'chapter 4 keeps its own status line');

  await open(3);
  assert.equal(log.statuses.at(-1).error, true);
  assert.match(log.statuses.at(-1).message, /broken\.png/);
  assert.equal(gallery.notice, null, 'the notice is dismissed once shown inline');

  log.statuses.length = 0;
  await open(3);
  assert.deepEqual(log.statuses, [], 'the failure is not repeated');
});

test('a failure after returning is shown in the gallery itself', LIMITED, async () => {
  const { gallery, decodes, log, open } = createHarness(new MemoryStore());
  await open(3);
  const upload = gallery.handleFiles([png('good.png'), png('broken.png')]);
  gallery.unmount();
  await open(3);
  decodes[0].finish();
  await settle();
  decodes[1].fail(new Error('The image could not be decoded.'));
  await upload;

  assert.equal(gallery.artworks.length, 1);
  assert.equal(log.statuses.at(-1).error, true);
  assert.match(log.statuses.at(-1).message, /^Added 1\. .*broken\.png/);
  assert.deepEqual(log.notices, []);
});

test('leaving during the refresh after an upload still reports its failure', LIMITED, async () => {
  const store = new MemoryStore();
  const { gallery, decodes, log, open } = createHarness(store);
  await open(3);
  const upload = gallery.handleFiles([png('broken.png')]);
  await open(4);
  await open(3);
  let releaseList;
  store.listByChapter = () => new Promise((resolve) => { releaseList = () => resolve([]); });
  decodes[0].fail(new Error('The image could not be decoded.'));
  await settle();
  gallery.unmount();
  releaseList();
  await upload;
  assert.equal(log.notices.length, 1);
  assert.equal(gallery.busy, false);
});

/* Just enough IndexedDB for GalleryStore.add. */
function fakeDatabase(records) {
  const later = (result) => {
    const request = { result };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  };
  return {
    transaction: () => ({
      objectStore: () => ({
        index: () => ({
          count: (number) => later(records.filter((record) => record.chapter === number).length)
        }),
        add: (record) => later(records.push(record))
      })
    })
  };
}

test('the store itself refuses the 61st image in a chapter', LIMITED, async () => {
  const records = filled(3, GALLERY_LIMITS.maxPerChapter - 1);
  const store = new GalleryStore();
  store.dbPromise = Promise.resolve(fakeDatabase(records));

  await store.add({ chapter: 3 });
  await assert.rejects(store.add({ chapter: 3 }), (error) => (
    error instanceof GalleryStoreError && error.code === 'full'
  ));
  await store.add({ chapter: 4 });
  assert.equal(records.filter((record) => record.chapter === 3).length, GALLERY_LIMITS.maxPerChapter);
});

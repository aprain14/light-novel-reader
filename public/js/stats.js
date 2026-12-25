// Reading time, "on hold" and bookmarks for each book.
// Every device keeps its own record and only ever changes that one. What you see is all of them added up,
// so reading on two devices never overwrites anything. Records follow the title and author, so they
// carry over when you add a newer EPUB of the same novel.
import { read, removeKeys, valuesOf, workKey, write } from './store.js';

const MOST_MARKS = 200;      // For each book, to keep its record small enough to sync.
const PAUSE = 2 * 60 * 1000; // Longest gap between touches that still counts as reading.

/* Records: { id, updatedAt, days: { '2026-12-23': seconds }, hold: { on, at },
   marks: { 'chapter file#paragraph': { on, at, chapter, index, text } } } */

const mine = id => read(`stats:${id}`) || { id, updatedAt: 0, days: {} };
const others = id => read(`stats-elsewhere:${id}`) || { id, days: {} };
const keep = record => write(`stats:${record.id}`, { ...record, updatedAt: Math.max(Date.now(), record.updatedAt + 1) });

function combine(records) {
  const total = { days: {}, hold: null, marks: {} };
  for (const { days, hold, marks = {} } of records) {
    for (const [day, seconds] of Object.entries(days)) total.days[day] = (total.days[day] || 0) + seconds;
    if (hold && hold.at > (total.hold?.at || 0)) total.hold = hold;
    for (const [key, mark] of Object.entries(marks)) if (mark.at > (total.marks[key]?.at || 0)) total.marks[key] = mark;
  }
  return total;
}
const everything = id => combine([mine(id), others(id)]);

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const validMark = m => isObject(m) && Number.isFinite(m.at)
  && (m.on === false || (m.on === true && typeof m.chapter === 'string' && typeof m.text === 'string' && Number.isInteger(m.index)));
export function validStats(r) {
  return isObject(r) && typeof r.id === 'string' && isObject(r.days)
    && Object.entries(r.days).every(([day, s]) => /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(s) && s >= 0)
    && (!r.hold || (typeof r.hold.on === 'boolean' && Number.isFinite(r.hold.at)))
    && (r.marks === undefined || (isObject(r.marks) && Object.values(r.marks).every(validMark)));
}

/* Counting time */

let book = null;
let last = 0;
let unsaved = 0;

export function startReading(opened) { book = opened; last = Date.now(); unsaved = 0; }
/** Call when the app comes back into view, so time spent away isn't counted. */
export function resumeReading() { last = Date.now(); }

/** Call on every scroll and tap. */
export function noteReading() {
  if (!book) return;
  const now = Date.now();
  unsaved += Math.min(Math.max(0, now - last), PAUSE);
  last = now;
  if (unsaved > 10_000) saveTime();
}

export function pauseReading() {
  noteReading();
  if (book && unsaved >= 1000) saveTime();
}
export function stopReading() { pauseReading(); book = null; }

function saveTime() {
  const record = mine(workKey(book));
  const seconds = Math.floor(unsaved / 1000);
  const today = dayName(new Date());
  record.days[today] = (record.days[today] || 0) + seconds;
  unsaved -= seconds * 1000;
  try { keep(record); } catch { /* Out of space. Your place matters more than the statistics. */ }
}

/* Showing it */

const dayName = date => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');

export const secondsRead = which => Object.values(everything(workKey(which)).days).reduce((a, b) => a + b, 0);

/* On hold */

export function setHold(which, on) {
  const record = mine(workKey(which));
  record.hold = { on, at: Date.now() };
  keep(record);
}

/** 'new', 'reading', 'hold' or 'finished'. Reading a book again takes it off hold by itself. */
export function statusOf(which, progress) { // `which` comes from listBooks.
  const { hold } = everything(workKey(which));
  if (hold?.on && hold.at > (progress?.updatedAt || 0)) return 'hold';
  if (!progress) return 'new';
  return progress.index >= which.chapters - 1 && progress.ratio >= 0.98 ? 'finished' : 'reading';
}

/* Bookmarks */

export const marksOf = which => Object.entries(everything(workKey(which)).marks).filter(([, mark]) => mark.on);

/** Returns false if the book already has as many bookmarks as it can hold. */
export function addMark(which, key, details) {
  const record = mine(workKey(which));
  if (marksOf(which).length >= MOST_MARKS) return false;
  record.marks = { ...record.marks, [key]: { ...details, on: true, at: Date.now() } };
  keep(record);
  return true;
}

export function removeMark(which, key) {
  const id = workKey(which);
  const record = mine(id);
  record.marks = { ...record.marks };
  // A bookmark made on another device stays in that device's record, so note here that it's gone.
  if (others(id).marks?.[key]?.on) record.marks[key] = { on: false, at: Date.now() };
  else delete record.marks[key];
  keep(record);
}

/* Sync and backup */

export const device = () => {
  if (!read('device')) write('device', crypto.randomUUID());
  return read('device');
};
export const ownRecords = () => valuesOf('stats:');

/** Replaces what this device knows about the other devices. Returns whether anything changed. */
export function setElsewhere(records) {
  const groups = new Map();
  for (const r of records) groups.set(r.id, [...(groups.get(r.id) || []), r]);
  const before = JSON.stringify(valuesOf('stats-elsewhere:').sort((a, b) => (a.id < b.id ? -1 : 1)));
  removeKeys('stats-elsewhere:');
  const now = [...groups].map(([id, list]) => ({ id, ...combine(list) })).sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const record of now) write(`stats-elsewhere:${record.id}`, record);
  return JSON.stringify(now) !== before;
}

export function exportStats() {
  const ids = new Set([...ownRecords(), ...valuesOf('stats-elsewhere:')].map(r => r.id));
  return [...ids].map(id => ({ id, ...everything(id) }));
}

/** Adds only what's missing, so restoring the same file twice changes nothing. */
export function restoreStats(records) {
  for (const saved of records.filter(validStats)) {
    const known = everything(saved.id);
    const record = mine(saved.id);
    let changed = false;
    for (const [day, seconds] of Object.entries(saved.days)) {
      const missing = seconds - (known.days[day] || 0);
      if (missing > 0) { record.days[day] = (record.days[day] || 0) + missing; changed = true; }
    }
    for (const [key, mark] of Object.entries(saved.marks || {})) {
      if (mark.at > (known.marks[key]?.at || 0)) { record.marks = { ...record.marks, [key]: mark }; changed = true; }
    }
    if (saved.hold && saved.hold.at > (known.hold?.at || 0)) { record.hold = saved.hold; changed = true; }
    if (changed) keep(record);
  }
}

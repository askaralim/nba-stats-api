import { it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { espnRows } = require('../../services/espnNews');
const notice = { id: 1, type: 'HeadlineNews', published: '2026-12-29T12:00Z', headline: 'Guard ruled out', description: 'Out tonight.' };
const photo = { type: 'header', width: 600, url: 'https://a.espncdn.com/photo/2026/player.jpg' };

it('keeps short notices with a real photo, never the video poster', () => {
  const [row] = espnRows([{ ...notice, images: [{ ...photo, type: 'Media', url: 'https://a.espncdn.com/photo/clip.jpg' }, photo] }]);
  expect(JSON.parse(row.images)).toEqual([photo.url]);
  expect(espnRows([{ ...notice, images: [{...photo,url:'https://example.org/a.jpg'}] }])[0].images).toBeNull();
});
it('rejects clips, promotions, previews and duplicate headlines', () => {
  expect(espnRows(['Media','Recap','Preview'].map(type => ({ ...notice, type })))).toEqual([]);
  expect(espnRows(['Fantasy basketball','NBA bets', 'Watch: a dunk'].map(headline => ({ ...notice, headline })))).toEqual([]);
  expect(espnRows([notice,{...notice,id:2,headline:'Sources: Guard ruled out'},{...notice,id:3,headline:'Guard cleared to play'}])).toHaveLength(2);
});
it('pauses on a billing failure without marking the batch failed', async () => {
  const db = require('../../config/db');
  const ai = require('../../services/openaiService');
  const job = require('../../services/newsTranslationService');
  const configured = db.isConfigured, key = ai.apiKey;
  try {
    db.isConfigured = true;
    ai.apiKey = 'test';
    const q = vi.spyOn(db,'query').mockResolvedValue({rows:[notice, notice]});
    const send = vi.spyOn(ai,'translateNewsArticle').mockRejectedValue({response:{status:402}});
    expect((await job.runTranslation()).processed).toBe(1);
    expect((await job.runTranslation()).processed).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(q).toHaveBeenCalledTimes(1);
  } finally {
    db.isConfigured = configured;
    ai.apiKey = key;
    vi.restoreAllMocks();
  }
});

// A short injury notice can stand alone. A video caption cannot.
const promotion = /\b(fantasy|sportsbook|betting|best bets?|nba bets?|prop bets?|picks and predictions|parlays?|dfs|poker|watch now|game highlights|trade grades|trade tracker)\b/i;
const photoUrl = /^https:\/\/[as]\.espncdn\.com\/photo\/[\w./-]+\.(?:jpe?g|png|webp)$/i;

function espnRows(articles) {
  const rows = [];
  const seen = new Set();
  for (const a of articles) {
    const title = a.headline?.trim();
    const body = a.description?.trim();
    const link = a.links?.web?.href;
    if (!a.id || !title || !body || !Date.parse(a.published)) continue;
    if (a.type && !['HeadlineNews', 'Story'].includes(a.type)) continue;
    if (/\/video\/|\/watch\//i.test(link) || promotion.test(title + ' ' + body)) continue;
    if (/^(watch|listen|highlights?|video|how to watch)\b/i.test(title)) continue;
    const leagues = a.categories?.filter(c => c.type === 'league') ?? [];
    if (leagues.length && !leagues.some(c => c.description === 'NBA')) continue;
    // Columns and rankings usually only supply a teaser to the feed.
    if (a.type === 'Story' && !/\b(suspended|ruled out|signed|agreed to|fired|injured|diagnosed|will miss|waived|announced)\b/i.test(title)) continue;
    const key = title.toLowerCase().replace(/^(sources?|report):\s*/, '').replace(/[^a-z0-9]+/g, ' ');
    if (seen.has(key)) continue;
    seen.add(key);
    const photo = a.images?.find(i => i.type === 'header' && photoUrl.test(i.url) && i.width >= 480);
    rows.push({
      source_id: 'espn_' + a.id, source_type: 'espn',
      original_title: title, original_content: body, original_source_url: link || null,
      original_author: a.byline || 'ESPN', published_at: a.published,
      translation_status: 'pending',
      images: photo ? JSON.stringify([photo.url]) : null,
      metadata: JSON.stringify({ type: a.type, credit: photo?.credit, headlineKey: key })
    });
  }
  return rows;
}

module.exports = { espnRows };

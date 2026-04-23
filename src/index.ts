/**
 * MusicBrainz API client for music metadata enrichment.
 * Includes integrations with Cover Art Archive, Wikidata, and iTunes.
 */

import axios from 'axios';
import {
  MusicBrainzArtistSearchSchema,
  MusicBrainzArtistDetailSchema,
  MusicBrainzReleaseGroupSearchSchema,
  MusicBrainzReleaseSearchSchema,
  MusicBrainzRecordingSearchSchema,
  CoverArtArchiveSchema,
  WikidataEntitySchema,
  ITunesSearchSchema,
} from './schemas';

export * from './schemas';

export interface MusicBrainzClientConfig {
  /** User-Agent header (MusicBrainz requires one). Default: 'MusicBrainzClient/1.0.0' */
  userAgent?: string;
  /** Max retries on 503/429/ECONNRESET. Default: 3 */
  maxRetries?: number;
  /** Initial retry delay in ms (doubles on each retry). Default: 2000 */
  initialRetryDelay?: number;
  /** MusicBrainz API timeout in ms. Default: 15000 */
  apiTimeout?: number;
  /** Cover Art Archive timeout in ms. Default: 10000 */
  coverArtTimeout?: number;
  /** iTunes API timeout in ms. Default: 10000 */
  itunesTimeout?: number;
  /** Delay between requests for rate limiting in ms. Default: 1500 */
  rateLimitDelay?: number;
}

export interface EnrichableItem {
  name: string;
  artist?: string | { name: string; '#text'?: string };
  image?: Array<{ '#text': string; size: string }>;
  previewUrl?: string;
}

const MUSICBRAINZ_API = 'https://musicbrainz.org/ws/2';
const COVER_ART_API = 'https://coverartarchive.org';
const WIKIDATA_API = 'https://www.wikidata.org/wiki/Special:EntityData';
const ITUNES_API = 'https://itunes.apple.com/search';

const defaults: Required<MusicBrainzClientConfig> = {
  userAgent: 'MusicBrainzClient/1.0.0',
  maxRetries: 3,
  initialRetryDelay: 2000,
  apiTimeout: 15000,
  coverArtTimeout: 10000,
  itunesTimeout: 10000,
  rateLimitDelay: 1500,
};

let config = { ...defaults };

/**
 * Configure the client. Call once at startup.
 */
export function configure(opts: MusicBrainzClientConfig): void {
  config = { ...config, ...opts };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch from MusicBrainz with retry and exponential backoff.
 */
async function fetchMusicBrainz(
  path: string,
  params: Record<string, string> = {},
): Promise<any> {
  let retries = config.maxRetries;
  let delayMs = config.initialRetryDelay;

  while (retries > 0) {
    try {
      const response = await axios.get(`${MUSICBRAINZ_API}${path}`, {
        params: { ...params, fmt: 'json' },
        headers: {
          'User-Agent': config.userAgent,
          Accept: 'application/json',
        },
        timeout: config.apiTimeout,
      });
      return response.data;
    } catch (error: any) {
      const isRetryable =
        error.code === 'ECONNRESET' ||
        error.response?.status === 503 ||
        error.response?.status === 429;

      if (isRetryable && retries > 1) {
        await delay(delayMs);
        delayMs *= 2;
        retries--;
        continue;
      }

      return null;
    }
  }
  return null;
}

/**
 * Get artist MusicBrainz ID by name.
 */
export async function getArtistMbid(artistName: string): Promise<string | null> {
  const data = await fetchMusicBrainz('/artist', {
    query: `artist:"${artistName}"`,
    limit: '1',
  });
  const validated = MusicBrainzArtistSearchSchema.safeParse(data);
  if (!validated.success) return null;
  return validated.data.artists?.[0]?.id || null;
}

function getCommonsUrl(filename: string, width: number = 800): string {
  const safeName = encodeURIComponent(filename.replace(/ /g, '_'));
  return `https://commons.wikimedia.org/wiki/Special:FilePath/${safeName}?width=${width}`;
}

function normalizeWikiCommons(url: string): string {
  if (url.includes('commons.wikimedia.org/wiki/File:')) {
    const parts = url.split('File:');
    return getCommonsUrl(parts[1]);
  }
  return url;
}

async function getWikidataImage(qid: string): Promise<string | null> {
  if (!qid) return null;
  try {
    const res = await axios.get(`${WIKIDATA_API}/${qid}.json`, {
      headers: { 'User-Agent': config.userAgent },
      timeout: config.apiTimeout,
    });
    const validated = WikidataEntitySchema.safeParse(res.data);
    if (!validated.success) return null;

    const entity = validated.data.entities[qid];
    const imageProp = entity.claims?.P18?.[0];
    if (imageProp) {
      const fileName = imageProp.mainsnak.datavalue.value;
      return getCommonsUrl(fileName);
    }
  } catch {
    // Silent fail
  }
  return null;
}

/**
 * Get artist image from MusicBrainz relations, Wikidata, or release cover art.
 * Fallback chain: direct image relation → Wikidata P18 → release cover art.
 */
export async function getArtistImage(artistMbid: string): Promise<string | null> {
  if (!artistMbid) return null;

  const data = await fetchMusicBrainz(`/artist/${artistMbid}`, { inc: 'url-rels' });
  const validated = MusicBrainzArtistDetailSchema.safeParse(data);
  if (!validated.success) return null;

  const relations = validated.data.relations || [];

  // 1. Direct image relation
  for (const rel of relations) {
    if (rel.type === 'image') {
      const resource = rel.url?.resource;
      if (resource) return normalizeWikiCommons(resource);
    }
  }

  // 2. Wikidata
  const wikidataRel = relations.find((r) => r.type === 'wikidata');
  if (wikidataRel) {
    const qid = wikidataRel.url?.resource?.split('/').pop();
    if (qid) {
      const wikiImage = await getWikidataImage(qid);
      if (wikiImage) return wikiImage;
    }
  }

  // 3. Release cover art
  return await getArtistReleaseImage(artistMbid);
}

/**
 * Get cover art from an artist's releases (albums/EPs).
 */
export async function getArtistReleaseImage(artistMbid: string): Promise<string | null> {
  const data = await fetchMusicBrainz('/release-group', {
    artist: artistMbid,
    limit: '3',
    type: 'album|ep',
  });
  const validated = MusicBrainzReleaseGroupSearchSchema.safeParse(data);
  if (!validated.success) return null;

  const releaseGroups = validated.data['release-groups'] || [];

  for (const rg of releaseGroups) {
    if (rg.id) {
      try {
        const res = await axios.get(`${COVER_ART_API}/release-group/${rg.id}`, {
          headers: { 'User-Agent': config.userAgent },
          timeout: config.coverArtTimeout,
        });
        const coverData = CoverArtArchiveSchema.safeParse(res.data);
        if (coverData.success) {
          const front = coverData.data.images.find((i) => i.front);
          if (front) return front.thumbnails?.['500'] || front.image;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

/**
 * Get cover art for a specific track.
 * Searches recordings, then checks Cover Art Archive for matching releases.
 */
export async function getCoverArt(
  artistName: string,
  trackName: string,
): Promise<string | null> {
  const query = `artist:"${artistName}" AND recording:"${trackName}"`;
  const data = await fetchMusicBrainz('/recording', { query, limit: '3' });
  const validated = MusicBrainzRecordingSearchSchema.safeParse(data);
  if (!validated.success) return null;

  const recordings = validated.data.recordings || [];

  for (const recording of recordings) {
    const releases = recording.releases || [];
    for (const release of releases) {
      if (release.id) {
        const cover = await checkCoverArtArchive(release.id);
        if (cover) return cover;
      }
    }
  }
  return null;
}

async function checkCoverArtArchive(releaseMbid: string): Promise<string | null> {
  try {
    const res = await axios.get(`${COVER_ART_API}/release/${releaseMbid}`, {
      headers: { 'User-Agent': config.userAgent },
      timeout: config.coverArtTimeout,
    });
    const validated = CoverArtArchiveSchema.safeParse(res.data);
    if (!validated.success) return null;

    const front = validated.data.images.find((i) => i.front);
    return front?.thumbnails?.['500'] || front?.image || null;
  } catch {
    return null;
  }
}

/**
 * Get album cover art.
 * Searches release groups, then falls back to individual releases.
 */
export async function getAlbumCover(
  artistName: string,
  albumName: string,
): Promise<string | null> {
  const query = `artist:"${artistName}" AND releasegroup:"${albumName}"`;
  const data = await fetchMusicBrainz('/release-group', { query, limit: '3' });
  const validated = MusicBrainzReleaseGroupSearchSchema.safeParse(data);
  if (!validated.success) return null;

  const releaseGroups = validated.data['release-groups'] || [];

  for (const rg of releaseGroups) {
    if (rg.id) {
      try {
        const res = await axios.get(`${COVER_ART_API}/release-group/${rg.id}`, {
          headers: { 'User-Agent': config.userAgent },
          timeout: config.coverArtTimeout,
        });
        const coverData = CoverArtArchiveSchema.safeParse(res.data);
        if (coverData.success) {
          const front = coverData.data.images.find((i) => i.front);
          if (front) return front.thumbnails?.['500'] || front.image;
        }
      } catch {
        // ignore
      }
    }
  }

  // Fallback: individual releases
  const releaseQuery = `artist:"${artistName}" AND release:"${albumName}"`;
  const releaseData = await fetchMusicBrainz('/release', { query: releaseQuery, limit: '3' });
  const releaseValidated = MusicBrainzReleaseSearchSchema.safeParse(releaseData);
  if (!releaseValidated.success) return null;

  const releases = releaseValidated.data.releases || [];
  for (const release of releases) {
    if (release.id) {
      const cover = await checkCoverArtArchive(release.id);
      if (cover) return cover;
    }
  }

  return null;
}

/**
 * Get audio preview URL from iTunes.
 * Can search by artist only or by artist + track name.
 */
export async function getAudioPreview(
  artist: string,
  track?: string,
): Promise<string | null> {
  try {
    if (!track) {
      const artistQuery = encodeURIComponent(artist);
      const artistRes = await axios.get(
        `${ITUNES_API}?term=${artistQuery}&entity=musicArtist&limit=1`,
        { timeout: config.itunesTimeout },
      );
      const artistData = ITunesSearchSchema.safeParse(artistRes.data);

      if (artistData.success && artistData.data.resultCount > 0) {
        const artistId = artistData.data.results[0].artistId;
        const lookupRes = await axios.get(
          `${ITUNES_API.replace('/search', '/lookup')}?id=${artistId}&entity=song&limit=1`,
          { timeout: config.itunesTimeout },
        );
        const lookupData = ITunesSearchSchema.safeParse(lookupRes.data);

        if (lookupData.success && lookupData.data.resultCount > 1) {
          return lookupData.data.results[1].previewUrl || null;
        }
      }
      return null;
    }

    const queryTerm = `${artist} ${track}`;
    const query = encodeURIComponent(queryTerm);
    const res = await axios.get(`${ITUNES_API}?term=${query}&media=music&limit=5`, {
      timeout: config.itunesTimeout,
    });
    const trackData = ITunesSearchSchema.safeParse(res.data);

    if (trackData.success && trackData.data.resultCount > 0) {
      const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const targetArtist = normalize(artist);

      const match = trackData.data.results.find((r) => {
        const resArtist = normalize(r.artistName || '');
        return resArtist.includes(targetArtist) || targetArtist.includes(resArtist);
      });

      return match?.previewUrl || null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Enrich artist items with better images and audio previews.
 * Replaces Last.fm placeholder images with MusicBrainz/Wikidata/Cover Art.
 */
export async function enrichArtistImages(
  artists: EnrichableItem[],
): Promise<EnrichableItem[]> {
  const enriched: EnrichableItem[] = [];

  for (const artist of artists) {
    try {
      const preview = await getAudioPreview(artist.name);
      if (preview) artist.previewUrl = preview;
    } catch {}

    const img = artist.image?.[2]?.['#text'];
    const isPlaceholder = !img || img.includes('2a96cbd8b46e442fc41c2b86b821562f');

    if (isPlaceholder) {
      try {
        let betterImage: string | null = null;
        const mbid = await getArtistMbid(artist.name);
        if (mbid) {
          betterImage = await getArtistImage(mbid);
          if (!betterImage) betterImage = await getArtistReleaseImage(mbid);
        }

        if (betterImage && artist.image) {
          artist.image = artist.image.map((i) => ({ ...i, '#text': betterImage! }));
        }
      } catch {}
    }
    enriched.push(artist);
    await delay(config.rateLimitDelay);
  }
  return enriched;
}

/**
 * Enrich track items with better images and audio previews.
 */
export async function enrichTrackImages(
  tracks: EnrichableItem[],
): Promise<EnrichableItem[]> {
  const enriched: EnrichableItem[] = [];

  for (const track of tracks) {
    try {
      const artistName =
        typeof track.artist === 'string' ? track.artist : track.artist?.name;
      if (artistName && track.name) {
        const preview = await getAudioPreview(artistName, track.name);
        if (preview) track.previewUrl = preview;
      }
    } catch {}

    const img = track.image?.[2]?.['#text'];
    const isPlaceholder = !img || img.includes('2a96cbd8b46e442fc41c2b86b821562f');

    if (isPlaceholder) {
      try {
        const artistName =
          typeof track.artist === 'string' ? track.artist : track.artist?.name;
        if (artistName && track.name) {
          const coverArt = await getCoverArt(artistName, track.name);
          if (coverArt && track.image) {
            track.image = track.image.map((i) => ({ ...i, '#text': coverArt! }));
          }
        }
      } catch {}
    }
    enriched.push(track);
    await delay(Math.round(config.rateLimitDelay * 0.8));
  }
  return enriched;
}

/**
 * Enrich album items with better cover art.
 */
export async function enrichAlbumImages(
  albums: EnrichableItem[],
): Promise<EnrichableItem[]> {
  const enriched: EnrichableItem[] = [];

  for (const album of albums) {
    const img = album.image?.[2]?.['#text'];
    const isPlaceholder = !img || img.includes('2a96cbd8b46e442fc41c2b86b821562f') || img === '';

    if (isPlaceholder) {
      try {
        const artistName =
          typeof album.artist === 'string' ? album.artist : album.artist?.name;
        if (artistName && album.name) {
          const cover = await getAlbumCover(artistName, album.name);
          if (cover && album.image) {
            album.image = album.image.map((i) => ({ ...i, '#text': cover! }));
          }
        }
      } catch {}
    }
    enriched.push(album);
    await delay(config.rateLimitDelay);
  }
  return enriched;
}

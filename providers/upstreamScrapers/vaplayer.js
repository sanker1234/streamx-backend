const { resolveImdbId } = require('../utils/tmdb');

const STREAM_API = 'https://streamdata.vaplayer.ru/api.php';
const BRIGHTPATH_ORIGIN = 'https://brightpathsignals.com';
const NEXTGEN_ORIGIN = 'https://nextgencloudfabric.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function fetchStreamUrlsWithParams(paramsObj, origin) {
    const params = new URLSearchParams(paramsObj);
    const url = `${STREAM_API}?${params.toString()}`;

    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);

        const resp = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': `${origin}/`,
                'Origin': origin,
                'Accept': '*/*'
            }
        });
        clearTimeout(timer);

        if (!resp.ok) return [];

        const json = await resp.json();
        if (json.status_code !== '200' && json.status_code !== 200) {
            return [];
        }

        return (json.data && json.data.stream_urls) || [];
    } catch {
        return [];
    }
}

function toStreams(streamUrls, labelSuffix = '', origin = BRIGHTPATH_ORIGIN) {
    return streamUrls.map((url, i) => ({
        name: 'VaPlayer',
        title: `VaPlayer${labelSuffix ? ` ${labelSuffix}` : ''} · HLS ${i + 1}`,
        url,
        quality: 'Auto',
        provider: 'VaPlayer',
        headers: {
            'Referer': `${origin}/`,
            'Origin': origin,
            'User-Agent': USER_AGENT
        }
    }));
}

async function getVaplayerStreams(tmdbId, mediaType = 'movie', seasonNum = null, episodeNum = null) {
    console.log(`[VaPlayer] Fetching streams for TMDB ID: ${tmdbId}, Type: ${mediaType}`);

    const type = mediaType === 'tv' ? 'tv' : 'movie';
    const isTV = type === 'tv';

    try {
        // Attempt 1: Direct TMDB query with brightpathsignals origin (CinePro / VidApi validated pipeline)
        const tmdbParams = { tmdb: String(tmdbId), type };
        if (isTV && seasonNum != null && episodeNum != null) {
            tmdbParams.season = String(seasonNum);
            tmdbParams.episode = String(episodeNum);
        }
        let urls = await fetchStreamUrlsWithParams(tmdbParams, BRIGHTPATH_ORIGIN);
        if (urls && urls.length > 0) {
            console.log(`[VaPlayer] Got ${urls.length} stream(s) via direct TMDB ${tmdbId}`);
            return toStreams(urls, isTV ? `S${seasonNum}E${episodeNum}` : '', BRIGHTPATH_ORIGIN);
        }

        // Attempt 2: IMDb ID query with nextgencloudfabric origin
        const imdbId = await resolveImdbId(type, tmdbId);
        if (imdbId && imdbId.startsWith('tt')) {
            const imdbParams = { imdb: imdbId, type };
            if (isTV && seasonNum != null && episodeNum != null) {
                imdbParams.season = String(seasonNum);
                imdbParams.episode = String(episodeNum);
            }
            urls = await fetchStreamUrlsWithParams(imdbParams, NEXTGEN_ORIGIN);
            if (urls && urls.length > 0) {
                console.log(`[VaPlayer] Got ${urls.length} stream(s) via IMDB ${imdbId}`);
                return toStreams(urls, isTV ? `S${seasonNum}E${episodeNum}` : '', NEXTGEN_ORIGIN);
            }
        }

        return [];
    } catch (err) {
        console.warn(`[VaPlayer] Error: ${err.message}`);
        return [];
    }
}

module.exports = { getVaplayerStreams };
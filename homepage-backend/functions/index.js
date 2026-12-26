const functions = require("firebase-functions");
const admin = require("firebase-admin");
const axios = require("axios");
const { google } = require("googleapis"); // eslint-disable-line no-unused-vars

// Initialize Firebase Admin SDK (only needs to be done once)
admin.initializeApp();
const db = admin.firestore();

// Credentials come from functions/.env, which the Firebase CLI loads at deploy
// time. (functions.config() is deprecated and shuts down in 2027.)
const CREDS = {
    spotify: { clientId: process.env.SPOTIFY_CLIENT_ID, clientSecret: process.env.SPOTIFY_CLIENT_SECRET },
    strava: { clientId: process.env.STRAVA_CLIENT_ID, clientSecret: process.env.STRAVA_CLIENT_SECRET },
    whoop: { clientId: process.env.WHOOP_CLIENT_ID, clientSecret: process.env.WHOOP_CLIENT_SECRET },
};

// Several fetchers in one cycle read the same published reading sheet; cache
// each CSV URL briefly so a cycle downloads it once instead of five times.
const CSV_CACHE_TTL_MS = 2 * 60 * 1000;
const csvCache = new Map();
async function fetchCsvCached(csvUrl) {
    const hit = csvCache.get(csvUrl);
    if (hit && Date.now() - hit.at < CSV_CACHE_TTL_MS) {
        return hit.response;
    }
    const response = await axios.get(csvUrl, { maxRedirects: 5, timeout: 10000 });
    csvCache.set(csvUrl, { at: Date.now(), response });
    return response;
}

// Spotify access tokens last an hour; reuse one across the ~20 calls per cycle
// instead of refreshing on every call.
let spotifyTokenCache = { token: null, expiresAt: 0 };

// --- Helper Functions for API Calls (Implement details later) ---

// Helper function to ensure Spotify token is valid
async function ensureSpotifyToken() {
    if (spotifyTokenCache.token && Date.now() < spotifyTokenCache.expiresAt) {
        return spotifyTokenCache.token;
    }
    const tokenDoc = await db.collection("config").doc("spotify").get();
    if (!tokenDoc.exists) {
        throw new Error("No Spotify refresh token found");
    }

    const refreshToken = tokenDoc.data().refresh_token;
    const clientId = CREDS.spotify.clientId;
    const clientSecret = CREDS.spotify.clientSecret;

    // Get fresh access token using refresh token
    const tokenResponse = await axios.post("https://accounts.spotify.com/api/token",
        new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
        }), {
            headers: {
                "Authorization": `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
                "Content-Type": "application/x-www-form-urlencoded",
            },
        },
    );

    // Update refresh token if Spotify provides a new one
    if (tokenResponse.data.refresh_token && tokenResponse.data.refresh_token !== refreshToken) {
        functions.logger.info("Spotify provided new refresh token, updating...");
        await db.collection("config").doc("spotify").update({
            refresh_token: tokenResponse.data.refresh_token,
            updated_at: new Date(),
        });
    }

    const expiresInMs = (tokenResponse.data.expires_in || 3600) * 1000;
    spotifyTokenCache = {
        token: tokenResponse.data.access_token,
        expiresAt: Date.now() + expiresInMs - 60 * 1000,
    };
    return tokenResponse.data.access_token;
}

async function getSpotifyData() {
    functions.logger.info("Fetching Spotify data...");

    try {
        const accessToken = await ensureSpotifyToken();

        // Get first track from specific playlist
        const playlistId = "78o6nYffU84LaDXu5V3tIh";

        // First, get playlist details to confirm we have the right one
        const playlistDetailsResponse = await axios.get(`https://api.spotify.com/v1/playlists/${playlistId}`, {
            headers: { "Authorization": `Bearer ${accessToken}` },
        });

        functions.logger.info(`Fetching from playlist: ${playlistDetailsResponse.data.name}`);

        const playlistResponse = await axios.get(`https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=1`, {
            headers: { "Authorization": `Bearer ${accessToken}` },
        });

        if (playlistResponse.data?.items?.length > 0) {
            const track = playlistResponse.data.items[0].track;
            functions.logger.info(`First track: ${track.name} by ${track.artists[0].name}`);
            return {
                title: track.name,
                artist: track.artists[0].name,
                playlistName: playlistDetailsResponse.data.name,
                spotifyUrl: track.external_urls?.spotify || "",
                fetchedAt: new Date(),
            };
        }

        return { title: "Playlist empty", artist: "", fetchedAt: new Date() };
    } catch (error) {
        functions.logger.error("Error fetching Spotify data:", error.response?.data || error.message);
        // Check if it's a token error
        if (error.response?.status === 400 && error.response?.data?.error === "invalid_grant") {
            functions.logger.error("Spotify refresh token expired or revoked - needs reauthorization");
            return { title: "Reauthorize Spotify", artist: "Token expired", fetchedAt: new Date() };
        }

        // Check if it's a rate limit error
        if (error.response?.status === 429) {
            functions.logger.warn("Spotify API rate limited");
            return { title: "Spotify rate limited", artist: "Try again later", fetchedAt: new Date() };
        }

        return { title: "Spotify unavailable", artist: "", fetchedAt: new Date() };
    }
}

async function getSpotifyListeningStats() {
    functions.logger.info("Fetching Spotify listening stats for last 6 months...");
    try {
        const accessToken = await ensureSpotifyToken();

        // Get top artists and tracks from last 6 months (medium_term = ~6 months)
        const [topArtistsResponse, topTracksResponse] = await Promise.all([
            axios.get("https://api.spotify.com/v1/me/top/artists?limit=3&time_range=medium_term", {
                headers: { "Authorization": `Bearer ${accessToken}` },
            }),
            axios.get("https://api.spotify.com/v1/me/top/tracks?limit=50&time_range=medium_term", {
                headers: { "Authorization": `Bearer ${accessToken}` },
            }),
        ]);

        const topArtists = topArtistsResponse.data.items.slice(0, 3).map((artist) => artist.name.toLowerCase());

        // Get top albums from tracks (group by album)
        const albumCounts = {};
        topTracksResponse.data.items.forEach((track) => {
            const albumName = track.album.name.toLowerCase();
            albumCounts[albumName] = (albumCounts[albumName] || 0) + 1;
        });

        const topAlbums = Object.keys(albumCounts)
            .sort((a, b) => albumCounts[b] - albumCounts[a])
            .slice(0, 3);

        // Return just the top artists and albums (no unreliable minute estimates)
        return {
            topArtists: topArtists,
            topAlbums: topAlbums,
            fetchedAt: new Date(),
        };
    } catch (error) {
        functions.logger.error("Error fetching Spotify stats:", error.response?.data || error.message);
        return {
            topArtists: ["kanye west", "mac miller", "drake"],
            topAlbums: ["my beautiful dark twisted fantasy", "circles", "views"],
            fetchedAt: new Date(),
        };
    }
}

const SUBSTACK_RSS_URL = "https://ckubal.substack.com/feed";

/**
 * Latest public post from Substack RSS (newest <item> is first).
 * @return {Promise<null|{title: string, url: string, publishedAt: Date, fetchedAt: Date}>}
 */
async function getLatestSubstackPost() {
    functions.logger.info("Fetching latest Substack post from RSS...");
    try {
        const response = await axios.get(SUBSTACK_RSS_URL, {
            timeout: 20000,
            headers: {
                "User-Agent": "CharlieHomepage/1.0 (+https://charliekubal.com)",
                "Accept": "application/rss+xml, application/xml, text/xml, */*",
            },
            maxContentLength: 12 * 1024 * 1024,
        });
        const xml = typeof response.data === "string" ? response.data : String(response.data);
        const itemMatch = xml.match(/<item>([\s\S]*?)<\/item>/i);
        if (!itemMatch) {
            functions.logger.warn("No RSS <item> found in Substack feed");
            return null;
        }
        const item = itemMatch[1];
        const titleMatch = item.match(/<title>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+))<\/title>/i);
        const linkMatch = item.match(/<link>([^<\s]+)<\/link>/i);
        const pubMatch = item.match(/<pubDate>([^<]+)<\/pubDate>/i);
        const titleRaw = (titleMatch && (titleMatch[1] || titleMatch[2]) || "").trim().replace(/\s+/g, " ");
        const url = (linkMatch && linkMatch[1] || "").trim();
        const publishedAt = pubMatch ? new Date(pubMatch[1].trim()) : null;
        if (!titleRaw || !url || !publishedAt || Number.isNaN(publishedAt.getTime())) {
            functions.logger.warn("Substack RSS parse incomplete", {
                hasTitle: !!titleRaw,
                hasUrl: !!url,
                pubDate: pubMatch && pubMatch[1],
            });
            return null;
        }
        let hostname = "";
        try {
            hostname = new URL(url).hostname || "";
        } catch {
            functions.logger.warn("Substack RSS link not a valid URL", url);
            return null;
        }
        if (!hostname.endsWith("substack.com")) {
            functions.logger.warn("Unexpected Substack link host", hostname);
            return null;
        }
        return {
            title: titleRaw,
            url: url,
            publishedAt: publishedAt,
            fetchedAt: new Date(),
        };
    } catch (error) {
        functions.logger.error("Error fetching Substack RSS:", error.response?.status || error.message);
        return null;
    }
}

const WEIRD_LITTLE_IDEAS_URL = "https://weirdlittleideas.com";

/**
 * Decode a small set of common HTML entities and strip any residual tags.
 * @param {string} str Raw inner HTML text.
 * @return {string} Cleaned plain text.
 */
function cleanHtmlText(str) {
    return (str || "")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&#0?39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, "\"")
        .replace(/&nbsp;/g, " ")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Find the href of the <a class="idea-item-link-wrapper"> wrapping the .idea-item
 * that starts at itemStart, if there is one. Linked builds render as
 * <a ...><div class="idea-item">, unlinked ones as a bare <div class="idea-item">.
 *
 * We look backwards from the item for the nearest opening <a>. If a </a> sits
 * between that anchor and this item, the anchor belongs to the *previous* build,
 * so this one is unlinked.
 * @param {string} html Full page HTML.
 * @param {number} itemStart Index where this .idea-item div opens.
 * @return {string} The wrapper href, or "" when the build has no link.
 */
function findBuildWrapperHref(html, itemStart) {
    const win = html.slice(Math.max(0, itemStart - 400), itemStart);
    const aIdx = win.lastIndexOf("<a ");
    if (aIdx === -1) return "";
    const fromA = win.slice(aIdx);
    if (/<\/a>/i.test(fromA)) return ""; // that anchor already closed - not ours
    if (!/idea-item-link-wrapper/i.test(fromA)) return "";
    const hrefMatch = fromA.match(/href="([^"]+)"/i);
    return hrefMatch ? hrefMatch[1].trim() : "";
}

/**
 * Fetch and parse the "BUILDS" from weirdlittleideas.com, newest first.
 * The page is static HTML: each build is a <div class="idea-item"> holding
 * .idea-identifier ("BUILD 012"), .idea-title, .idea-subtext, .idea-tags and an
 * image, optionally wrapped in <a class="idea-item-link-wrapper">.
 *
 * Every build is returned, linked or not, to stay consistent with what
 * weirdlittleideas.com itself shows. Builds without a link come back with
 * url: "" and the frontend renders them as non-clickable cards.
 *
 * A title may carry a parenthetical status span, e.g. "magic 8 (in review)".
 * That is split out into `status` so the title stays clean.
 * @return {Promise<Array<{identifier: string, number: number, title: string,
 *   status: string, subtext: string, url: string, image: string, tags: string[]}>>}
 */
async function getWeirdLittleIdeasBuilds() {
    functions.logger.info("Fetching builds from weirdlittleideas.com...");
    try {
        const response = await axios.get(WEIRD_LITTLE_IDEAS_URL, {
            timeout: 20000,
            headers: {
                "User-Agent": "CharlieHomepage/1.0 (+https://charliekubal.com)",
                "Accept": "text/html,application/xhtml+xml,*/*",
            },
            maxContentLength: 12 * 1024 * 1024,
        });
        const html = typeof response.data === "string" ? response.data : String(response.data);

        // Resolve relative build links/images against the site origin.
        const resolve = (u) => {
            if (!u) return "";
            if (/^https?:\/\//i.test(u)) return u;
            return `${WEIRD_LITTLE_IDEAS_URL}/${u.replace(/^\/+/, "")}`;
        };

        // Walk every .idea-item div. The <a> wrapper is optional, so we can't key
        // off it. Each item's segment runs until the next item opens.
        // ("<div" guards against matching the idea-item-link-wrapper anchor.)
        const itemOpenRe = /<div\b[^>]*\bclass="[^"]*\bidea-item\b[^"]*"[^>]*>/gi;
        const starts = [];
        let openMatch;
        while ((openMatch = itemOpenRe.exec(html)) !== null) starts.push(openMatch.index);
        starts.push(html.length);

        const builds = [];
        for (let i = 0; i < starts.length - 1; i++) {
            const seg = html.slice(starts[i], starts[i + 1]);

            const idMatch = seg.match(/class="idea-identifier"[^>]*>\s*([^<]+?)\s*</i);
            const identifier = idMatch ? cleanHtmlText(idMatch[1]) : "";
            if (!/^BUILD\b/i.test(identifier)) continue; // skip reflections/objects/etc.

            const numMatch = identifier.match(/(\d+)/);
            const number = numMatch ? parseInt(numMatch[1], 10) : 0;

            // Split a trailing "(status)" span out of the title, e.g. "magic 8 (in review)".
            const titleMatch = seg.match(/class="idea-title"[^>]*>([\s\S]*?)<\/h3>/i);
            const titleHtml = titleMatch ? titleMatch[1] : "";
            const statusMatch = titleHtml.match(/<span\b[^>]*>\s*\(([^)]*)\)\s*<\/span>/i);
            const status = statusMatch ? cleanHtmlText(statusMatch[1]) : "";
            const title = cleanHtmlText(statusMatch ? titleHtml.replace(statusMatch[0], "") : titleHtml);
            if (!title) continue;

            const subtextMatch = seg.match(/class="idea-subtext"[^>]*>([\s\S]*?)<\/p>/i);
            const imgMatch = seg.match(/<img[^>]*\bsrc="([^"]+)"/i);

            const tags = [];
            const tagsBlock = seg.match(/class="idea-tags"[^>]*>([\s\S]*?)<\/div>/i);
            if (tagsBlock) {
                const tagRe = /class="tag"[^>]*>([\s\S]*?)<\/span>/gi;
                let tagMatch;
                while ((tagMatch = tagRe.exec(tagsBlock[1])) !== null) {
                    const t = cleanHtmlText(tagMatch[1]);
                    if (t) tags.push(t);
                }
            }

            builds.push({
                identifier,
                number,
                title,
                status,
                subtext: subtextMatch ? cleanHtmlText(subtextMatch[1]) : "",
                url: resolve(findBuildWrapperHref(html, starts[i])),
                image: resolve(imgMatch ? imgMatch[1].trim() : ""),
                tags,
            });
        }

        // Newest first by build number (DOM order is already newest-first, but be safe).
        builds.sort((a, b) => b.number - a.number);
        functions.logger.info(`Parsed ${builds.length} builds; latest: ${builds[0]?.title || "none"}`);
        return builds;
    } catch (error) {
        functions.logger.error("Error fetching weirdlittleideas builds:", error.response?.status || error.message);
        return [];
    }
}

/* eslint-disable no-unused-vars */
async function getWhoopData() {
    functions.logger.info("Fetching WHOOP data...");

    try {
        // Check if WHOOP tokens exist
        const tokenDoc = await db.collection("config").doc("whoop").get();
        if (!tokenDoc.exists) {
            functions.logger.warn("No WHOOP tokens found");
            return { status: "Connect WHOOP", performance: null, fetchedAt: new Date() };
        }

        const { refresh_token: refreshToken, access_token: accessToken, expires_at: expiresAt } = tokenDoc.data();
        const clientId = CREDS.whoop.clientId;
        const clientSecret = CREDS.whoop.clientSecret;

        if (!clientId || !clientSecret) {
            return { status: "WHOOP not configured", performance: null, fetchedAt: new Date() };
        }

        let currentAccessToken = accessToken;

        // Check if token needs refresh
        if (Date.now() / 1000 > expiresAt) {
            functions.logger.info("Refreshing WHOOP token...");
            const refreshResponse = await axios.post("https://api.prod.whoop.com/oauth/oauth2/token",
                new URLSearchParams({
                    grant_type: "refresh_token",
                    refresh_token: refreshToken,
                    client_id: clientId,
                    client_secret: clientSecret,
                }), {
                    headers: {
                        "Content-Type": "application/x-www-form-urlencoded",
                    },
                });

            currentAccessToken = refreshResponse.data.access_token;

            // Update stored tokens
            await db.collection("config").doc("whoop").update({
                access_token: refreshResponse.data.access_token,
                refresh_token: refreshResponse.data.refresh_token,
                expires_at: Math.floor(Date.now() / 1000) + refreshResponse.data.expires_in,
            });
        }

        // Get latest recovery data using WHOOP API v2
        const recoveryResponse = await axios.get("https://api.prod.whoop.com/developer/v2/recovery", {
            headers: { "Authorization": `Bearer ${currentAccessToken}` },
            params: { limit: 1 },
        });

        const latestRecovery = recoveryResponse.data.records[0];
        if (!latestRecovery) {
            return { status: "No recent recovery data", performance: null, strain: null, fetchedAt: new Date() };
        }

        const performance = latestRecovery.score?.recovery_score;
        let status = "unknown";

        if (performance > 85) status = "great";
        else if (performance >= 70) status = "good";
        else if (performance >= 55) status = "okay";
        else if (performance < 55) status = "not the best";

        // Get today's cycle data for strain
        const today = new Date();
        const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString();
        const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).toISOString();

        let todaysStrain = null;
        try {
            const cycleResponse = await axios.get("https://api.prod.whoop.com/developer/v2/cycle", {
                headers: { "Authorization": `Bearer ${currentAccessToken}` },
                params: {
                    limit: 1,
                    start: startOfDay,
                    end: endOfDay,
                },
            });

            const todaysCycle = cycleResponse.data.records[0];
            if (todaysCycle && todaysCycle.score) {
                todaysStrain = Math.round(todaysCycle.score.strain * 10) / 10; // Round to 1 decimal
            }
        } catch (strainError) {
            functions.logger.warn("Could not fetch strain data:", strainError.message);
        }

        return {
            status,
            performance: Math.round(performance),
            strain: todaysStrain,
            fetchedAt: new Date(),
        };
    } catch (error) {
        functions.logger.error("Error fetching WHOOP data:", error);
        return { status: "WHOOP unavailable", performance: null, strain: null, fetchedAt: new Date() };
    }
}

async function getBookData() {
    functions.logger.info("Fetching Book data from Google Sheets CSV...");

    try {
        // Use the working CSV URL from your weird little ideas site
        const csvUrl = "https://docs.google.com/spreadsheets/d/e/" +
            "2PACX-1vQjPR6atSEfc5ItyFLmzEzabJeXG_Tit6_Bbmwu31_JptS4trGGtDR0zla6Q99yNtK9j9VS3VVsf5Ug/" +
            "pub?gid=1869146893&single=true&output=csv";

        const response = await fetchCsvCached(csvUrl);
        const csvText = response.data;

        // Split into rows and filter out empty ones
        const rows = csvText.split("\n").filter((row) => row.trim() !== "");

        if (rows.length === 0) {
            return { title: "No data found", author: "", fetchedAt: new Date() };
        }

        // Look for "In progress" in column N (index 13) starting from row 25 (index 24)
        // Currently reading pulls from: Recents sheet (GID 1869146893)
        // - Column N (index 13) = Status (look for "In progress")
        // - Column K (index 10) = Title
        // - Column L (index 11) = Author
        // - Starting from row 25 (0-indexed = 24)
        let currentBook = null;

        // Start from row 25 (0-indexed = 24) and go up to row 500 or end of data
        functions.logger.info(`Scanning rows 25-500 for "In progress" status (total rows: ${rows.length})`);
        let checkedRows = 0;
        for (let i = 24; i < Math.min(500, rows.length); i++) {
            const row = rows[i];
            const columns = parseCSVRow(row);

            // Status is in column N (0-indexed = 13)
            const status = columns[13] ? columns[13].trim().replace(/"/g, "") : "";

            // Debug first few rows to see what we're getting
            if (i < 30 && status) {
                const title = columns[10] ? columns[10].trim().replace(/"/g, "") : "";
                functions.logger.info(`Row ${i + 1}: Status="${status}", Title="${title}"`);
            }

            // Check for various status formats (case-insensitive)
            const normalizedStatus = status.toLowerCase();
            if (normalizedStatus === "in progress" || normalizedStatus === "in-progress") {
                currentBook = columns;
                const title = columns[10] ? columns[10].trim().replace(/"/g, "") : "";
                const author = columns[11] ? columns[11].trim().replace(/"/g, "") : "";
                functions.logger.info(`Found book in progress at row ${i + 1}: "${title}" by ${author}`);
                break;
            }
            checkedRows++;
        }
        functions.logger.info(`Checked ${checkedRows} rows for "In progress" status`);

        if (!currentBook) {
            functions.logger.warn("No book found with 'In progress' status in rows 25-500");
            return { title: "No book in progress", author: "", fetchedAt: new Date() };
        }

        // Extract title from column K (index 10) and author from column L (index 11)
        const title = currentBook[10] ? currentBook[10].trim().replace(/"/g, "") : "Unknown";
        const author = currentBook[11] ? currentBook[11].trim().replace(/"/g, "") : "Unknown";

        functions.logger.info(`Current book: ${title} by ${author}`);

        return {
            title,
            author,
            fetchedAt: new Date(),
        };
    } catch (error) {
        functions.logger.error("Error fetching book data:", error);
        // Return a fallback book instead of showing error to users
        return {
            title: "Playland",
            author: "Andrew Carlin",
            fetchedAt: new Date(),
        };
    }
}

async function getFavoriteRappers() {
    functions.logger.info("Fetching favorite rappers from Google Sheets CSV...");

    try {
        // Use the same CSV URL as books
        const csvUrl = "https://docs.google.com/spreadsheets/d/e/" +
            "2PACX-1vQjPR6atSEfc5ItyFLmzEzabJeXG_Tit6_Bbmwu31_JptS4trGGtDR0zla6Q99yNtK9j9VS3VVsf5Ug/" +
            "pub?gid=1869146893&single=true&output=csv";

        const response = await fetchCsvCached(csvUrl);
        const csvText = response.data;

        // Split into rows and filter out empty ones
        const rows = csvText.split("\n").filter((row) => row.trim() !== "");

        functions.logger.info(`Total CSV rows: ${rows.length}`);

        if (rows.length === 0) {
            return [];
        }

        const rappers = [];

        // Extract rappers from column A (index 0), rows 101-110 (spreadsheet A101:A110)
        // Row 100 (0-indexed 99) contains the title
        // Rows 101-110 (0-indexed 100-109) contain the actual rappers
        for (let i = 99; i < Math.min(111, rows.length); i++) {
            const row = rows[i];
            const columns = row.split(",");

            // Column A is index 0
            const rapper = columns[0] ? columns[0].trim().replace(/"/g, "") : "";

            functions.logger.info(
                `Row ${i + 1} (spreadsheet), Column A (index 0): "${rapper}" | Full row length: ${columns.length}`,
            );

            // Skip the title row but include all actual rapper entries
            if (i === 99) {
                functions.logger.info(`Title row: "${rapper}"`);
                continue; // Skip title row
            }

            // Add any non-empty value
            if (rapper && rapper !== "" && rapper !== "F") {
                rappers.push(rapper.toLowerCase());
                functions.logger.info(`Added rapper #${rappers.length}: ${rapper}`);
            } else {
                functions.logger.info(`Skipped empty/invalid rapper: "${rapper}"`);
            }
        }

        functions.logger.info(`Total rappers found: ${rappers.length}, List: [${rappers.join(", ")}]`);
        return rappers;
    } catch (error) {
        functions.logger.error("Error fetching favorite rappers:", error);
        return [];
    }
}

async function getTasteMusicLists() {
    functions.logger.info("Fetching taste music lists...");

    try {
        // Get spreadsheet data for column V title and rappers
        const csvUrl = "https://docs.google.com/spreadsheets/d/e/" +
            "2PACX-1vQjPR6atSEfc5ItyFLmzEzabJeXG_Tit6_Bbmwu31_JptS4trGGtDR0zla6Q99yNtK9j9VS3VVsf5Ug/" +
            "pub?gid=1869146893&single=true&output=csv";

        const response = await fetchCsvCached(csvUrl);
        const csvText = response.data;
        const rows = csvText.split("\n").filter((row) => row.trim() !== "");

        const tasteLists = [];

        if (rows.length >= 100) {
            // Get titles from row 100 (0-indexed = 99) for columns A and B
            const headerRow = rows[99];
            const headerColumns = parseCSVRow(headerRow);
            const titleA = headerColumns[0] ? headerColumns[0].trim().replace(/"/g, "") : "";
            const titleB = headerColumns[1] ? headerColumns[1].trim().replace(/"/g, "") : "";

            functions.logger.info(`Taste lists headers: titleA="${titleA}", titleB="${titleB}"`);

            // Get rappers from column A, rows 101-110
            const rappersList = [];
            for (let i = 100; i < Math.min(111, rows.length); i++) {
                const row = rows[i];
                const columns = parseCSVRow(row);
                const rapper = columns[0] ? columns[0].trim().replace(/"/g, "") : "";

                if (rapper && rapper !== "F" && rapper.length > 0) {
                    rappersList.push(rapper.toLowerCase());
                }
            }

            functions.logger.info(`Found ${rappersList.length} rappers`);

            if (titleA && rappersList.length > 0) {
                tasteLists.push({
                    title: titleA.toLowerCase(),
                    items: rappersList,
                });
            }

            // Get albums from column B, rows 101-110
            const albumsList = [];
            for (let i = 100; i < Math.min(111, rows.length); i++) {
                const row = rows[i];
                const columns = parseCSVRow(row);
                const album = columns[1] ? columns[1].trim().replace(/"/g, "") : "";

                if (album && album.length > 0) {
                    albumsList.push(album.toLowerCase());
                }
            }

            functions.logger.info(`Found ${albumsList.length} albums`);

            if (titleB && albumsList.length > 0) {
                // Create albums with Spotify URLs and images
                const albumsWithUrls = await Promise.all(albumsList.map(async (albumText) => {
                    const spotifyData = await searchSpotifyAlbum(albumText);
                    return {
                        name: albumText,
                        url: spotifyData?.url || null,
                        image: spotifyData?.image || null,
                    };
                }));

                tasteLists.push({
                    title: titleB.toLowerCase(),
                    items: albumsWithUrls,
                });
            }
        }

        // Get songs from Spotify playlist 6MpHzCTg0si4e63LU6yC0l
        const playlistTracks = await getSpotifyPlaylistTracks("6MpHzCTg0si4e63LU6yC0l", 10);
        if (playlistTracks && playlistTracks.length > 0) {
            const songsList = playlistTracks.map((track) => {
                // Remove parentheses and everything after them
                const cleanTitle = track.title.split("(")[0].trim();
                return `${cleanTitle.toLowerCase()} - ${track.artist.toLowerCase()}`;
            });

            tasteLists.push({
                title: "favorite songs of all time",
                items: songsList,
                playlistUrl: "https://open.spotify.com/playlist/6MpHzCTg0si4e63LU6yC0l",
            });
        }

        // Get favorite podcast episodes from Spotify playlist 0kcYF4CGf8G9BlzZSqXHyW
        const podcastEpisodes = await getPodcastEpisodes("0kcYF4CGf8G9BlzZSqXHyW", 10);
        if (podcastEpisodes && podcastEpisodes.length > 0) {
            const episodesList = podcastEpisodes.map((episode) =>
                `${episode.name} - ${episode.show}`,
            );

            tasteLists.push({
                title: "favorite podcast episodes",
                items: episodesList,
                playlistUrl: "https://open.spotify.com/playlist/0kcYF4CGf8G9BlzZSqXHyW",
            });
        }

        functions.logger.info(`Found ${tasteLists.length} taste music lists`);
        return tasteLists;
    } catch (error) {
        functions.logger.error("Error fetching taste music lists:", error);
        return [];
    }
}

async function searchSpotifyAlbum(albumText) {
    try {
        // Special handling for specific albums with known Spotify IDs
        const albumIdMappings = {
            "watch the throne - jay-z & kanye west": "2if1gb3t6IkhiKzrtS9Glc",
        };

        // Check if this is a special case where we know the album ID
        if (albumIdMappings[albumText.toLowerCase()]) {
            const albumId = albumIdMappings[albumText.toLowerCase()];
            const accessToken = await ensureSpotifyToken();

            // Get album details directly by ID
            const albumResponse = await axios.get(`https://api.spotify.com/v1/albums/${albumId}`, {
                headers: { "Authorization": `Bearer ${accessToken}` },
            });

            if (albumResponse.data) {
                return {
                    url: albumResponse.data.external_urls.spotify,
                    image: albumResponse.data.images && albumResponse.data.images.length > 0 ?
                        albumResponse.data.images[0].url :
                        null,
                };
            }
        }

        // Hardcoded mappings for albums that might not be found by search
        const hardcodedAlbums = {
            "2001 - dr. dre": {
                url: "https://open.spotify.com/album/7q2B4M5EiBkqrlsNW8lB7N",
                image: "https://i.scdn.co/image/ab67616d00001e029b19c107109de740bad72df5",
            },
        };

        if (hardcodedAlbums[albumText.toLowerCase()]) {
            return hardcodedAlbums[albumText.toLowerCase()];
        }

        const accessToken = await ensureSpotifyToken();

        // Parse album text format "album title - artist"
        const parts = albumText.split(" - ");
        if (parts.length < 2) {
            functions.logger.warn(`Invalid album format: ${albumText}`);
            return null;
        }

        const albumName = parts[0].trim();
        const artistName = parts[1].trim();

        // Search for album on Spotify
        const searchQuery = `album:"${albumName}" artist:"${artistName}"`;
        const searchUrl = `https://api.spotify.com/v1/search?q=${encodeURIComponent(searchQuery)}&type=album&limit=1`;

        const response = await axios.get(searchUrl, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
            },
        });

        if (response.data.albums.items && response.data.albums.items.length > 0) {
            const album = response.data.albums.items[0];
            return {
                url: album.external_urls.spotify,
                image: album.images && album.images.length > 0 ? album.images[0].url : null,
            };
        }

        functions.logger.warn(`No Spotify album found for: ${albumText}`);
        return null;
    } catch (error) {
        functions.logger.error(`Error searching for album ${albumText}:`, error);
        return null;
    }
}

async function getThisYearReads() {
    functions.logger.info("Fetching this year reads from Recents sheet I24:N90 range...");

    // Use Recents sheet GID for "this year" data (same as getBookData)
    // The Recents sheet has columns I, K, L, N with the current year's reads
    const gid = "1869146893"; // Recents sheet GID
    const csvUrl = "https://docs.google.com/spreadsheets/d/e/" +
        "2PACX-1vQjPR6atSEfc5ItyFLmzEzabJeXG_Tit6_Bbmwu31_JptS4trGGtDR0zla6Q99yNtK9j9VS3VVsf5Ug/" +
        `pub?gid=${gid}&single=true&output=csv`;

    try {
        functions.logger.info(`Fetching CSV from URL: ${csvUrl}`);
        const response = await fetchCsvCached(csvUrl);
        const rows = response.data.trim().split("\n");
        functions.logger.info(`Fetched CSV, total rows: ${rows.length}`);

        const booksByMonth = {};
        // Flat list in sheet-row order = the true reading order (oldest first).
        const booksInOrder = [];
        const monthNames = ["january", "february", "march", "april", "may", "june",
            "july", "august", "september", "october", "november", "december"];

        // Process rows 24-90 (I24:N90 range) for 2026 sheet
        // Column mapping: I=month (index 8), K=title (index 10), L=author (index 11), N=status (index 13)
        let debugCount = 0;
        let totalRowsProcessed = 0;
        let rowsWithData = 0;
        let rowsSkippedNoTitleAuthor = 0;
        let rowsSkippedNotCompleted = 0;
        let rowsSkippedNoMonth = 0;
        let rowsAdded = 0;

        // Debug: Log row 1 first to see if columns J-N are present
        if (rows.length > 0) {
            const row1Cols = parseCSVRow(rows[0]);
            functions.logger.info(`Row 1 has ${row1Cols.length} columns`);
            const colLabels = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O"];
            const row1Data = row1Cols.map((val, idx) => {
                const label = colLabels[idx] || `Col${idx}`;
                return `${label}(${idx})='${val}'`;
            }).join(", ");
            functions.logger.info(`Row 1 all columns: ${row1Data}`);
        }

        // Debug: Log the first few rows to understand the structure
        // The CSV export might have fewer columns than expected
        if (rows.length > 23) {
            functions.logger.info(`2026 sheet has ${rows.length} total rows, checking rows 24-90`);
            for (let i = 23; i < Math.min(30, rows.length); i++) {
                const cols = parseCSVRow(rows[i]);
                functions.logger.info(`Row ${i+1} has ${cols.length} columns`);
                // Log all columns with their indices to understand the structure
                const colLabels = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O"];
                const colData = cols.map((val, idx) => {
                    const label = colLabels[idx] || `Col${idx}`;
                    return `${label}(${idx})='${val}'`;
                }).join(", ");
                functions.logger.info(`Row ${i+1} all columns: ${colData}`);
            }
        }

        for (let i = 23; i < Math.min(90, rows.length); i++) { // 0-indexed, so row 24 = index 23
            const row = rows[i];
            const columns = parseCSVRow(rows[i]);

            // Column mapping for 2026 sheet I24:N90:
            // Expected: I = month (index 8), K = title (index 10), L = author (index 11), N = status (index 13)
            // BUT: CSV export only includes columns up to the last column with data
            // If the 2026 sheet only has 9 columns (A-I), then K, L, N don't exist in the CSV
            //
            // Solution: The Google Sheet needs to have data in columns J, K, L, M, N in an early row
            // OR we need to find where the data actually is in the 9-column CSV
            //
            // For now, log all columns to see what we actually have
            if (i < 30 && columns.length > 0) {
                const allCols = columns.map((val, idx) => {
                    const colLabel = String.fromCharCode(65 + idx); // A, B, C, ...
                    return `${colLabel}(${idx})="${val}"`;
                }).join(", ");
                functions.logger.info(`Row ${i+1} all columns (${columns.length} total): ${allCols}`);
            }

            // Try to access columns - if CSV has < 14 columns, we can't access K, L, N
            const monthNumber = columns.length > 8 ? (columns[8] ? parseInt(columns[8].trim()) : 0) : 0;
            const ratingRaw = columns.length > 9 ? (columns[9] ? columns[9].trim().replace(/"/g, "") : "") : "";
            let title = columns.length > 10 ? (columns[10] ? columns[10].trim() : "") : "";
            const authorRaw = columns.length > 11 ? (columns[11] ? columns[11].trim() : "") : "";
            const genreRaw = columns.length > 12 ? (columns[12] ? columns[12].trim() : "") : "";
            const status = columns.length > 13 ? (columns[13] ? columns[13].trim() : "") : "";
            const comment = columns.length > 14 ? (columns[14] ? columns[14].trim().replace(/"/g, "") : "") : "";

            // If CSV doesn't have enough columns, log detailed warning
            if (columns.length < 14) {
                if (i < 30) {
                    const lastCol = String.fromCharCode(65 + columns.length - 1);
                    functions.logger.warn(
                        `Row ${i+1}: CSV only has ${columns.length} columns (A-${lastCol}). ` +
                        "Cannot access columns K(10), L(11), N(13). " +
                        "The Google Sheet needs data in columns J, K, L, M, N in an early row " +
                        "(e.g., row 1) so they are included in the CSV export.",
                    );
                }
                // Skip this row since we can't get the data
                continue;
            }

            // Clean up title - remove leading numbers/ratings if present (e.g., "4 11th Hour" -> "11th Hour")
            // Handle both single and multiple digits at the start
            const originalTitle = title;
            title = title.replace(/^\d+\s+/, "").trim();
            if (!title && originalTitle) {
                // If title became empty after removing numbers, use original (edge case)
                title = originalTitle;
            }
            title = title.toLowerCase();

            // Clean up author - remove genre suffix (F/NF) if present
            const author = authorRaw.replace(/\s+(F|NF|Fiction|Non-Fiction|Nonfiction)$/i, "").trim().toLowerCase();

            // Skip rows with #N/A in the specific fields we care about
            // Don't skip the whole row if #N/A is in other columns (like A24)
            if (title === "#n/a" || author === "#n/a" || status === "#n/a" ||
                title.includes("#n/a") || author.includes("#n/a") || status.includes("#n/a")) {
                functions.logger.info(`Row ${i+1} skipped: contains #N/A in title/author/status fields`);
                continue;
            }

            // Skip if we don't have the required data (after cleanup)
            if (!title || !author) {
                if (i < 30) {
                    functions.logger.info(
                        `Row ${i+1} skipped: missing title or author (title='${title}', author='${author}')`,
                    );
                }
                continue;
            }

            // Debug logging for all rows with title/author data
            if (title || author) {
                const month = monthNumber > 0 && monthNumber <= 12 ? monthNames[monthNumber - 1] : "";
                const normalizedStatus = status.toLowerCase().trim();
                const isCompleted = normalizedStatus === "completed" ||
                                    normalizedStatus === "complete" ||
                                    normalizedStatus === "done" ||
                                    normalizedStatus === "finished" ||
                                    normalizedStatus === "read" ||
                                    status === "✓" ||
                                    status.trim() === "✓";
                functions.logger.info(
                    `Row ${i+1}: monthNumber=${monthNumber}, month='${month}', status='${status}' ` +
                    `(normalized='${normalizedStatus}', isCompleted=${isCompleted}), ` +
                    `title='${title}', author='${author}', columns.length=${columns.length}`,
                );
                if (debugCount < 30) debugCount++;
            }

            // Convert month number to month name
            const month = monthNumber > 0 && monthNumber <= 12 ? monthNames[monthNumber - 1] : "";

            // Only include completed books - check various status formats (case-insensitive)
            const normalizedStatus = status.toLowerCase().trim();
            const isCompleted = normalizedStatus === "completed" ||
                                normalizedStatus === "complete" ||
                                normalizedStatus === "done" ||
                                normalizedStatus === "finished" ||
                                normalizedStatus === "read" ||
                                status === "✓" ||
                                status.trim() === "✓";

            // Debug logging for first few rows with status
            if (debugCount < 10 && status) {
                functions.logger.info(
                    `Row ${i+1}: status="${status}" (normalized="${normalizedStatus}"), ` +
                    `isCompleted=${isCompleted}, title="${title}", month="${month}"`,
                );
                debugCount++;
            }

            totalRowsProcessed++;
            if (title && author) rowsWithData++;

            if (isCompleted && title && month) {
                if (!booksByMonth[month]) {
                    booksByMonth[month] = [];
                }

                // normalize the F/NF genre column to the full form used elsewhere
                const genre = /^n/i.test(genreRaw) ? "Non-Fiction" : (/^f/i.test(genreRaw) ? "Fiction" : genreRaw);
                const bookEntry = {
                    title: title,
                    author: author,
                    month: month,
                    rating: ratingRaw || "",
                    genre: genre || "",
                    comment: comment || "",
                };
                booksByMonth[month].push(bookEntry);
                booksInOrder.push(bookEntry); // preserve true reading (row) order
                rowsAdded++;
                functions.logger.info(`Added completed book: "${title}" by ${author} (${month})`);
            } else if (title) {
                // Log books that have title but aren't completed or missing month
                if (!isCompleted) {
                    rowsSkippedNotCompleted++;
                    if (i < 30) {
                        const msg = `Row ${i+1}: Book "${title}" not included - ` +
                            `status="${status}" (isCompleted=${isCompleted})`;
                        functions.logger.info(msg);
                    }
                } else if (!month) {
                    rowsSkippedNoMonth++;
                    if (i < 30) {
                        functions.logger.info(
                            `Row ${i+1}: Book "${title}" not included - missing month (monthNumber=${monthNumber})`,
                        );
                    }
                }
            } else {
                rowsSkippedNoTitleAuthor++;
            }
        }

        const summaryMsg =
            `Processing summary: totalRowsProcessed=${totalRowsProcessed}, ` +
            `rowsWithData=${rowsWithData}, rowsAdded=${rowsAdded}, ` +
            `rowsSkippedNotCompleted=${rowsSkippedNotCompleted}, ` +
            `rowsSkippedNoMonth=${rowsSkippedNoMonth}, ` +
            `rowsSkippedNoTitleAuthor=${rowsSkippedNoTitleAuthor}`;
        functions.logger.info(summaryMsg);

        // Convert to array and sort by month (most recent first)
        const monthlyReads = [];
        const currentMonth = new Date().getMonth(); // 0-11
        const currentYear = new Date().getFullYear();

        // Log all months that have books
        const booksByMonthKeys = Object.keys(booksByMonth).join(", ");
        functions.logger.info(
            `Current date: ${currentYear}-${currentMonth + 1}, booksByMonth keys: ${booksByMonthKeys}`,
        );
        Object.keys(booksByMonth).forEach((month) => {
            const bookTitles = booksByMonth[month].map((b) => b.title);
            functions.logger.info(
                `Month ${month} has ${booksByMonth[month].length} books: ${JSON.stringify(bookTitles)}`,
            );
        });

        // Add months in reverse order (most recent first)
        // Include all months from current month back to January
        // If we're in 2026, include all months from current month back
        for (let i = currentMonth; i >= 0; i--) {
            const monthName = monthNames[i];
            if (booksByMonth[monthName] && booksByMonth[monthName].length > 0) {
                monthlyReads.push({
                    month: monthName,
                    books: booksByMonth[monthName].reverse(), // Most recent books first within month
                });
                functions.logger.info(
                    `Added month ${monthName} with ${booksByMonth[monthName].length} books`,
                );
            } else {
                functions.logger.info(`Skipping month ${monthName} - no books or empty array`);
            }
        }

        const totalBooks = Object.values(booksByMonth).flat().length;
        functions.logger.info(
            `Found ${monthlyReads.length} months with completed reads, total books: ${totalBooks}`,
        );

        const result = {
            type: "thisYear",
            year: new Date().getFullYear(),
            monthlyReads: monthlyReads,
            books: booksInOrder, // flat, in true reading order (oldest first)
        };

        functions.logger.info(`getThisYearReads returning: ${JSON.stringify(result, null, 2)}`);
        return result;
    } catch (error) {
        functions.logger.error("Error fetching this year reads:", error);
        return null;
    }
}

async function getAnnualReadingLists() {
    functions.logger.info("Fetching annual reading lists from published Google Sheets...");

    // Annual Reading Lists pull from individual year sheets by GID
    // NOTE: To find a sheet's GID, open the sheet in Google Sheets and check the URL:
    // The GID is the number after #gid= in the URL
    //
    // Sheet structures:
    // - 2025: A=year, B=month, C=rating, D=title, E=author, G=genre (fiction/non-fiction)
    // - 2024: B=month, C=rating, D=title, E=author, G=genre (fiction/non-fiction)
    // - 2023: A=month, B=rating, C=title, D=author, F=genre (fiction/non-fiction)
    // - 2022: A=rating, B=title, C=author, E=genre (fiction/non-fiction)
    // - 2021: A=title, B=author, C=genre (fiction/non-fiction), D=rating
    const yearSheets = {
        2025: "2110174287",
        2024: "82205515",
        2023: "1354905140",
        2022: "0",
        2021: "1481213422",
    };

    const allYearLists = [];

    try {
        for (const [year, gid] of Object.entries(yearSheets)) {
            const csvUrl = "https://docs.google.com/spreadsheets/d/e/" +
                "2PACX-1vQjPR6atSEfc5ItyFLmzEzabJeXG_Tit6_Bbmwu31_JptS4trGGtDR0zla6Q99yNtK9j9VS3VVsf5Ug/" +
                `pub?gid=${gid}&single=true&output=csv`;

            functions.logger.info(`Fetching ${year} data from GID ${gid}`);

            try {
                const response = await fetchCsvCached(csvUrl);
                const rows = response.data.trim().split("\n");

                const fictionBooks = [];
                const nonfictionBooks = [];

                // Parse books based on sheet structure
                const booksWithMonth = [];

                for (let i = 1; i < rows.length; i++) { // Skip header row (i=0)
                    const columns = parseCSVRow(rows[i], 8);

                    // Check if this is 2025 sheet (has year column) or individual year sheet
                    let month;
                    let rating;
                    let title;
                    let author;
                    let genre;
                    if (year === "2025") {
                        // 2025 structure: A=year (may be present), B=month, C=rating, D=title, E=author, G=genre
                        // Skip header rows (like "Fiction" in column D)
                        const yearCol = columns[0] ? columns[0].trim() : "";
                        const titleCol = columns[3] ? columns[3].trim() : "";

                        // Skip if it's a header row (like "Fiction" in title column) or empty
                        if (!titleCol || titleCol.toLowerCase() === "fiction" ||
                            titleCol.toLowerCase() === "non-fiction") {
                            continue;
                        }

                        // Use columns B, C, D, E, G (indices 1, 2, 3, 4, 6)
                        month = columns[1] ? parseInt(columns[1]) : null;
                        rating = columns[2] ? columns[2].trim() : "";
                        title = titleCol;
                        author = columns[4] ? columns[4].trim() : "";
                        genre = columns[6] ? columns[6].trim() : "";
                    } else if (year === "2024") {
                        // 2024 structure: B=month, C=rating, D=title, E=author, G=genre
                        month = columns[1] ? parseInt(columns[1]) : null;
                        rating = columns[2] ? columns[2].trim() : "";
                        title = columns[3] ? columns[3].trim() : "";
                        author = columns[4] ? columns[4].trim() : "";
                        genre = columns[6] ? columns[6].trim() : "";
                    } else if (year === "2022") {
                        // 2022 structure: A=rating, B=title, C=author, E=F/NF
                        rating = columns[0] ? columns[0].trim() : "";
                        title = columns[1] ? columns[1].trim() : "";
                        author = columns[2] ? columns[2].trim() : "";
                        genre = columns[4] ? columns[4].trim() : "";
                        month = null;
                    } else if (year === "2021") {
                        // 2021 structure: A=title, B=author, C=F/NF, D=rating
                        title = columns[0] ? columns[0].trim() : "";
                        author = columns[1] ? columns[1].trim() : "";
                        genre = columns[2] ? columns[2].trim() : "";
                        rating = columns[3] ? columns[3].trim() : "";
                        month = null;
                    } else {
                        // Fallback: assume 2023 structure
                        month = columns[0] ? parseInt(columns[0]) : null;
                        rating = columns[1] ? columns[1].trim() : "";
                        title = columns[2] ? columns[2].trim() : "";
                        author = columns[3] ? columns[3].trim() : "";
                        genre = columns[5] ? columns[5].trim() : "";
                    }

                    if (i < 5) { // Debug first 5 rows
                        functions.logger.info(`${year} Row ${i}: ` +
                            `month="${month}" rating="${rating}" title="${title}" author="${author}" genre="${genre}"`);
                    }

                    // Only include valid book data
                    if (title && author && rating && genre) {
                        booksWithMonth.push({
                            title: title.toLowerCase(),
                            author: author.toLowerCase(),
                            rating: rating,
                            month: month || 0,
                            genre: genre.toLowerCase(),
                        });
                    }
                }

                // Sort by rating descending (highest first) for all years
                // Parse rating as float for proper numeric comparison (handles "4.5", "5", etc.)
                booksWithMonth.sort((a, b) => {
                    const ratingA = parseFloat(a.rating) || 0;
                    const ratingB = parseFloat(b.rating) || 0;
                    return ratingB - ratingA; // Descending order (highest first)
                });

                // Group into fiction/nonfiction
                // Normalize genre values: handle "F"/"NF", "fiction"/"non-fiction", "fiction"/"nonfiction", etc.
                booksWithMonth.forEach((book) => {
                    const bookData = {
                        title: book.title,
                        author: book.author,
                        rating: book.rating,
                    };

                    const normalizedGenre = book.genre.toLowerCase().trim();
                    // Handle various genre formats: "f", "fiction", "non-fiction", "nonfiction", "nf", etc.
                    if (normalizedGenre === "fiction" || normalizedGenre === "f") {
                        fictionBooks.push(bookData);
                    } else if (normalizedGenre === "non-fiction" ||
                               normalizedGenre === "nonfiction" ||
                               normalizedGenre === "nf" ||
                               (normalizedGenre.includes("non") &&
                                normalizedGenre.includes("fiction"))) {
                        nonfictionBooks.push(bookData);
                    } else {
                        // Log unmatched genres for debugging
                        functions.logger.warn(
                            `${year}: Unmatched genre "${book.genre}" ` +
                            `(normalized: "${normalizedGenre}") for book ` +
                            `"${book.title}" by ${book.author}`,
                        );
                    }
                });

                functions.logger.info(`${year}: Found ${fictionBooks.length} fiction, ` +
                    `${nonfictionBooks.length} nonfiction books`);
                if (year === "2025") {
                    functions.logger.info(`2025 Debug: Total books parsed: ${booksWithMonth.length}, ` +
                        `Fiction: ${fictionBooks.length}, Non-fiction: ${nonfictionBooks.length}`);
                    if (booksWithMonth.length > 0) {
                        functions.logger.info(
                            "2025 Debug: First few books - " +
                            `Title: "${booksWithMonth[0].title}", ` +
                            `Author: "${booksWithMonth[0].author}", ` +
                            `Genre: "${booksWithMonth[0].genre}"`,
                        );
                    } else {
                        functions.logger.warn("2025 Debug: No books parsed from 2025 sheet!");
                    }
                }

                // Create lists for each genre if they have books
                const yearNum = parseInt(year);
                if (fictionBooks.length > 0) {
                    const listObj = {
                        title: `${year} fiction`,
                        year: yearNum,
                        type: "fiction",
                        page: 1,
                        totalPages: 1,
                        items: fictionBooks,
                        startNumber: 1,
                    };
                    functions.logger.info(
                        `${year}: Creating fiction list with year=${yearNum}`,
                    );
                    allYearLists.push(listObj);
                } else {
                    functions.logger.info(
                        `${year}: No fiction books found, skipping fiction list`,
                    );
                }

                if (nonfictionBooks.length > 0) {
                    const listObj = {
                        title: `${year} nonfiction`,
                        year: yearNum,
                        type: "nonfiction",
                        page: 1,
                        totalPages: 1,
                        items: nonfictionBooks,
                        startNumber: 1,
                    };
                    functions.logger.info(
                        `${year}: Creating nonfiction list with year=${yearNum}`,
                    );
                    allYearLists.push(listObj);
                } else {
                    functions.logger.info(
                        `${year}: No nonfiction books found, skipping nonfiction list`,
                    );
                }
            } catch (yearError) {
                functions.logger.error(
                    `Error fetching data for year ${year} (GID ${gid}):`,
                    yearError.message,
                );
                functions.logger.error("Error stack:", yearError.stack);
            }
        }

        functions.logger.info(`Found ${allYearLists.length} annual reading lists total`);
        const yearsInLists = [...new Set(allYearLists.map((list) => list.year))];
        functions.logger.info(`Years in lists: ${yearsInLists.join(", ")}`);
        return allYearLists;
    } catch (error) {
        functions.logger.error("Error fetching annual reading lists:", error);
        return [];
    }
}

async function getPodcastEpisodes(playlistId = "0kcYF4CGf8G9BlzZSqXHyW", limit = 10) {
    functions.logger.info(`Fetching podcast episodes from Spotify playlist: ${playlistId}`);

    try {
        const accessToken = await ensureSpotifyToken();

        // Get episodes from playlist with episode details
        const fieldsParam = "items(track(id,name,description,duration_ms,release_date," +
            "external_urls,show.name,album.name,type))";
        const playlistResponse = await axios.get(
            `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=${limit}&fields=${fieldsParam}`,
            {
                headers: { "Authorization": `Bearer ${accessToken}` },
            },
        );

        if (playlistResponse.data?.items?.length > 0) {
            const episodePromises = playlistResponse.data.items
                .filter((item) => item.track && item.track.type === "episode")
                .slice(0, limit)
                .map(async (item) => {
                    const episode = item.track;

                    // Fetch individual episode details to get description
                    try {
                        const episodeDetailResponse = await axios.get(
                            `https://api.spotify.com/v1/episodes/${episode.id}`,
                            {
                                headers: { "Authorization": `Bearer ${accessToken}` },
                            },
                        );

                        const episodeDetail = episodeDetailResponse.data;
                        const description = episodeDetail.description || "";

                        // Fetch show artwork
                        let showArtwork = null;
                        if (episodeDetail.show?.id) {
                            try {
                                const showResponse = await axios.get(
                                    `https://api.spotify.com/v1/shows/${episodeDetail.show.id}`,
                                    {
                                        headers: { "Authorization": `Bearer ${accessToken}` },
                                    },
                                );

                                const showData = showResponse.data;
                                if (showData.images && showData.images.length > 0) {
                                    // Get medium-sized image (usually index 1, or largest available)
                                    showArtwork = showData.images[1]?.url || showData.images[0]?.url;
                                }
                            } catch (showError) {
                                functions.logger.warn(
                                    `Could not fetch show artwork for ${episodeDetail.show.id}:`,
                                    showError.message,
                                );
                            }
                        }
                        return {
                            name: episode.name.toLowerCase(),
                            show: (episode.album?.name || episode.show?.name || "unknown podcast").toLowerCase(),
                            description: description,
                            duration: episode.duration_ms,
                            releaseDate: episode.release_date || new Date().toISOString(),
                            url: episode.external_urls?.spotify || "",
                            synopsis: description ?
                                generateSynopsis(description).toLowerCase() : "no description available",
                            formattedDuration: formatDuration(episode.duration_ms),
                            formattedDate: formatDate(episode.release_date),
                            showArtwork: showArtwork,
                        };
                    } catch (error) {
                        functions.logger.error(`Error fetching episode ${episode.id}:`, error);
                        // Fallback to playlist data
                        const description = episode.description || "";
                        return {
                            name: episode.name.toLowerCase(),
                            show: (episode.album?.name || episode.show?.name || "unknown podcast").toLowerCase(),
                            description: description,
                            duration: episode.duration_ms,
                            releaseDate: episode.release_date || new Date().toISOString(),
                            url: episode.external_urls?.spotify || "",
                            synopsis: description ?
                                generateSynopsis(description).toLowerCase() : "no description available",
                            formattedDuration: formatDuration(episode.duration_ms),
                            formattedDate: formatDate(episode.release_date),
                            showArtwork: null,
                        };
                    }
                });

            const episodes = await Promise.all(episodePromises);

            functions.logger.info(`Found ${episodes.length} podcast episodes`);
            return episodes;
        }

        return [];
    } catch (error) {
        functions.logger.error("Error fetching podcast episodes:", error);
        return [];
    }
}

function parseCSVRow(row, maxColumns = null) {
    const result = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < row.length; i++) {
        const char = row[i];
        const nextChar = row[i + 1];

        if (char === "\"") {
            if (inQuotes && nextChar === "\"") {
                // Escaped quote
                current += "\"";
                i++; // Skip next quote
            } else {
                // Toggle quote state
                inQuotes = !inQuotes;
            }
        } else if (char === "," && !inQuotes) {
            // End of field
            result.push(current.trim());
            current = "";
            // Stop parsing if we've reached the max columns needed
            if (maxColumns && result.length >= maxColumns) {
                break;
            }
        } else {
            current += char;
        }
    }

    // Add the last field if we haven't reached max columns
    if (!maxColumns || result.length < maxColumns) {
        result.push(current.trim());
    }

    return result;
}

async function getFavoriteReads() {
    functions.logger.info("Fetching favorite reads from Google Sheets CSV...");

    try {
        // Recent Favs pulls from: Recents sheet (GID 1869146893)
        const csvUrl = "https://docs.google.com/spreadsheets/d/e/" +
            "2PACX-1vQjPR6atSEfc5ItyFLmzEzabJeXG_Tit6_Bbmwu31_JptS4trGGtDR0zla6Q99yNtK9j9VS3VVsf5Ug/" +
            "pub?gid=1869146893&single=true&output=csv";

        const response = await fetchCsvCached(csvUrl);
        const csvText = response.data;
        const rows = csvText.split("\n").filter((row) => row.trim() !== "");

        const recentReads = [];
        const lastFiveYearsReads = [];

        if (rows.length >= 1) {
            // Use fixed title instead of reading from spreadsheet
            const title = "favorite recent reads";

            functions.logger.info(`Using fixed title: "${title}"`);

            // Get reading stats from A18 (row 17, column 0)
            // Format: "NF: Y | F: Z"
            let readingStats = null;
            if (rows.length > 17) {
                const statsRow = rows[17]; // Row 18 (0-indexed as 17)
                const statsColumns = parseCSVRow(statsRow);
                const statsText = statsColumns[0] ? statsColumns[0].trim().replace(/"/g, "") : "";

                functions.logger.info(`Reading stats from A18: "${statsText}"`);

                // Parse "NF: Y | F: Z" format
                const match = statsText.match(/NF:\s*(\d+)\s*\|\s*F:\s*(\d+)/);
                if (match) {
                    const nf = parseInt(match[1]);
                    const f = parseInt(match[2]);
                    const total = nf + f;

                    readingStats = {
                        total: total,
                        nonFiction: nf,
                        fiction: f,
                        year: new Date().getFullYear(),
                    };

                    functions.logger.info(`Parsed stats: ${total} total (${nf} NF, ${f} F)`);
                }
            }

            // Debug: log first few raw rows to understand structure
            functions.logger.info(`Total rows available: ${rows.length}`);
            for (let debugIdx = 0; debugIdx < Math.min(3, rows.length); debugIdx++) {
                const debugRow = rows[debugIdx];
                const debugCols = parseCSVRow(debugRow);
                functions.logger.info(`Debug Row ${debugIdx}: C="${debugCols[2]}" D="${debugCols[3]}"`);
            }

            // Recent Favs: Get books from C1:G10 (rows 0-9, columns C-G)
            // But also check A24+ (rows 23+) for 2026/2025 books
            // Column mapping: C=rating (index 2), D=title (index 3),
            // E=author (index 4), F=summary (index 5), G=genre (index 6)
            // For A24+ range: A=year (index 0), C=rating (index 2), D=title (index 3), etc.
            functions.logger.info("Fetching recent favs from C1:G10 and A24+");

            // First, try C1:G10 (rows 0-9)
            for (let i = 0; i < Math.min(10, rows.length); i++) {
                const row = rows[i];
                const columns = parseCSVRow(row);

                const favYear = columns[0] ? columns[0].trim().replace(/"/g, "") : "";
                const favMonth = columns[1] ? columns[1].trim().replace(/"/g, "") : "";
                const rating = columns[2] ? columns[2].trim().replace(/"/g, "") : "";
                const bookTitle = columns[3] ? columns[3].trim().replace(/"/g, "") : "";
                const author = columns[4] ? columns[4].trim().replace(/"/g, "") : "";
                const summary = columns[5] ? columns[5].trim().replace(/"/g, "") : "";
                const genre = columns[6] ? columns[6].trim().replace(/"/g, "") : "";

                // Skip rows with #N/A or error values
                if (bookTitle === "#N/A" || bookTitle === "#N/A" ||
                    rating === "#N/A" || author === "#N/A" ||
                    bookTitle.toLowerCase().includes("#n/a") ||
                    rating.toLowerCase().includes("#n/a")) {
                    functions.logger.info(`Row ${i} skipped: contains #N/A error`);
                    continue;
                }

                functions.logger.info(
                    `Row ${i} (sheet row ${i+1}): ` +
                    `Title="${bookTitle}", Author="${author}", Rating="${rating}"`,
                );

                // Stop if we hit a gap (empty title) - but only if it's truly empty, not an error
                if (!bookTitle || bookTitle.length === 0) {
                    functions.logger.info(`Stopping at row ${i} due to empty title`);
                    break;
                }

                // Require both title and author for a valid book entry
                if (bookTitle && author) {
                    recentReads.push({
                        title: bookTitle.toLowerCase(),
                        author: author.toLowerCase(),
                        rating: rating || "",
                        summary: summary || "",
                        genre: genre || "",
                        year: favYear ? parseInt(favYear) || 0 : 0,
                        month: favMonth ? parseInt(favMonth) || 0 : 0,
                    });
                    functions.logger.info(`Added recent read: "${bookTitle}" by ${author}`);
                } else {
                    functions.logger.warn(
                        `Row ${i} skipped: missing title or author (title="${bookTitle}", author="${author}")`,
                    );
                }
            }

            // Also check A24+ (rows 23+) for 2026/2025 books, but only check about 15 rows
            // This range has: A=year, B=month, C=rating, D=title, E=author, F=summary/genre
            // Stop after checking ~15 rows from A24 to avoid duplicates and going too far
            const maxRow = Math.min(23 + 15, rows.length); // Check rows 24-38 (about 15 rows)
            for (let i = 23; i < maxRow; i++) {
                const row = rows[i];
                const columns = parseCSVRow(row);

                // Skip rows with #N/A errors
                const year = columns[0] ? columns[0].trim().replace(/"/g, "") : "";
                const monthCol = columns[1] ? columns[1].trim().replace(/"/g, "") : "";
                const rating = columns[2] ? columns[2].trim().replace(/"/g, "") : "";
                const bookTitle = columns[3] ? columns[3].trim().replace(/"/g, "") : "";
                const author = columns[4] ? columns[4].trim().replace(/"/g, "") : "";
                const summary = columns[5] ? columns[5].trim().replace(/"/g, "") : "";
                const genre = columns[6] ? columns[6].trim().replace(/"/g, "") : "";

                // Skip #N/A errors
                if (year === "#N/A" || rating === "#N/A" || bookTitle === "#N/A" ||
                    author === "#N/A" || year.toLowerCase().includes("#n/a") ||
                    rating.toLowerCase().includes("#n/a") ||
                    bookTitle.toLowerCase().includes("#n/a") ||
                    author.toLowerCase().includes("#n/a")) {
                    functions.logger.info(`Row ${i+1} skipped: contains #N/A error`);
                    continue;
                }

                // Only process rows with year 2025 or 2026
                const yearNum = parseInt(year);
                if (isNaN(yearNum) || (yearNum !== 2025 && yearNum !== 2026)) {
                    // If we've passed valid data and hit invalid year, we might be done
                    // But continue in case there are more valid entries later
                    continue;
                }

                // Stop if we hit a completely empty row (no year, no title)
                if (!year && !bookTitle) {
                    functions.logger.info(`Stopping at row ${i+1} due to empty row`);
                    break;
                }

                // Require both title and author for a valid book entry
                if (bookTitle && author && yearNum) {
                    recentReads.push({
                        title: bookTitle.toLowerCase(),
                        author: author.toLowerCase(),
                        rating: rating || "",
                        summary: summary || "",
                        genre: genre || "",
                        year: yearNum || 0,
                        month: monthCol ? parseInt(monthCol) || 0 : 0,
                    });
                    functions.logger.info(
                        `Added recent read from row ${i+1}: "${bookTitle}" by ${author} (${yearNum})`,
                    );
                }
            }
            functions.logger.info(`Total recent reads found: ${recentReads.length}`);

            // Last Five Years Favs: Get books from C52:G62 (rows 51-61, columns C-G)
            // Column mapping: C=rating (index 2), D=title (index 3),
            // E=author (index 4), F=summary (index 5), G=genre (index 6)
            functions.logger.info("Fetching last five years books from C52:G62");
            for (let i = 51; i < Math.min(62, rows.length); i++) {
                const row = rows[i];
                // Only parse up to column G (index 6) to avoid comma issues in later columns
                const columns = parseCSVRow(row, 7);

                functions.logger.info(`Row ${i+1} limited parsed columns (${columns.length} total):`,
                    columns.slice(0, 7).map((col, idx) => `[${idx}]="${col}"`));

                const rating = columns[2] ? columns[2].trim().replace(/"/g, "") : "";
                const bookTitle = columns[3] ? columns[3].trim().replace(/"/g, "") : "";
                const author = columns[4] ? columns[4].trim().replace(/"/g, "") : "";
                const summary = columns[5] ? columns[5].trim().replace(/"/g, "") : "";
                const genre = columns[6] ? columns[6].trim().replace(/"/g, "") : "";

                functions.logger.info(`Row ${i} (sheet row ${i+1}): Title="${bookTitle}", Author="${author}"`);

                // Stop if we hit a gap (empty title)
                if (!bookTitle || bookTitle.length === 0) {
                    functions.logger.info(`Stopping at row ${i} due to empty title`);
                    break;
                }

                // Require both title and author for a valid book entry
                if (bookTitle && author) {
                    lastFiveYearsReads.push({
                        title: bookTitle.toLowerCase(),
                        author: author.toLowerCase(),
                        rating: rating || "",
                        summary: summary || "",
                        genre: genre || "",
                    });
                    functions.logger.info(`Added last five years read: "${bookTitle}" by ${author}`);
                } else {
                    functions.logger.warn(
                        `Row ${i} skipped: missing title or author (title="${bookTitle}", author="${author}")`,
                    );
                }
            }

            functions.logger.info(
                `Found ${recentReads.length} recent reads and ${lastFiveYearsReads.length} last five years reads`,
            );
            return {
                title: title.toLowerCase(),
                recentReads: recentReads,
                lastFiveYearsReads: lastFiveYearsReads,
                stats: readingStats,
            };
        }

        return null;
    } catch (error) {
        functions.logger.error("Error fetching favorite reads:", error);
        return null;
    }
}


function generateSynopsis(description) {
    // Simple synopsis generation - take first two sentences or first 150 chars, more casual
    if (!description) return "no description available";
    // Remove common podcast intro phrases and make more casual
    const cleanDesc = description
        .replace(/In this episode,?\s*/gi, "")
        .replace(/Today we discuss\s*/gi, "")
        .replace(/Listen as\s*/gi, "")
        .replace(/Join us\s*/gi, "")
        .trim();
    const sentences = cleanDesc.split(/[.!?]+/).filter((s) => s.trim().length > 0);
    if (sentences.length >= 2) {
        return sentences.slice(0, 2).join(". ").trim() + ".";
    } else if (sentences.length === 1) {
        return sentences[0].trim() + ".";
    } else {
        // Fallback to first 150 characters - shorter for single line format
        return cleanDesc.substring(0, 150).trim() + (cleanDesc.length > 150 ? "..." : "");
    }
}

function formatDuration(durationMs) {
    const totalSeconds = Math.floor(durationMs / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    if (hours > 0) {
        return `${hours}h ${minutes}m`;
    } else {
        return `${minutes}m`;
    }
}

function formatDate(dateString) {
    const date = new Date(dateString);
    const month = (date.getMonth() + 1).toString();
    const day = date.getDate().toString();
    const year = date.getFullYear().toString().slice(-2);
    return `${month}/${day}/${year}`;
}

async function getSpotifyPlaylistTracks(playlistId, limit = 10) {
    functions.logger.info(`Fetching tracks from Spotify playlist: ${playlistId}`);

    try {
        const accessToken = await ensureSpotifyToken();

        // Get playlist info and tracks
        const [playlistResponse, tracksResponse] = await Promise.all([
            axios.get(`https://api.spotify.com/v1/playlists/${playlistId}`, {
                headers: { "Authorization": `Bearer ${accessToken}` },
            }),
            axios.get(`https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=${limit}`, {
                headers: { "Authorization": `Bearer ${accessToken}` },
            }),
        ]);

        const tracks = tracksResponse.data.items.map((item) => ({
            title: item.track.name,
            artist: item.track.artists[0].name,
            uri: item.track.uri,
        }));

        const playlistInfo = {
            name: playlistResponse.data.name,
            description: playlistResponse.data.description,
            image: playlistResponse.data.images && playlistResponse.data.images.length > 0 ?
                playlistResponse.data.images[0].url :
                null,
            tracks: tracks,
            playlistId: playlistId,
        };

        functions.logger.info(`Retrieved ${tracks.length} tracks from playlist ${playlistId}`);
        return playlistInfo;
    } catch (error) {
        functions.logger.error(`Error fetching Spotify playlist ${playlistId}:`, error);
        return { tracks: [], playlistId: playlistId, name: null, image: null };
    }
}

async function getMusicPlaylists() {
    functions.logger.info("Fetching music playlists...");

    const playlists = {
        "current": "78o6nYffU84LaDXu5V3tIh",
        "all-time": "6MpHzCTg0si4e63LU6yC0l",
        "2026": "6mfdni1VmpNdmW7364Kk70",
        "2025": "3ILugd3oiZeLsqFuQ8p8La",
        "2024": "4DVC4v8cIx73Ym1zSKJwhB",
        "2023": "4efiAHCeCZkvikFpsa4sgj",
        "2022": "1QIt5jA8cWTEMU33Lflgia",
        "2021": "0RUgKC663B8wU7qaoEbZMA",
        "2020": "0rxI2BfACjyrDHUNuOKBKc",
        "2019": "2W61X8pZKymtxWHgPAZ9HO",
        "2018": "30ssyPGT2rlIef4fvtIVhy",
        "2017": "3gqwJU8LgDQePS2wXwJBDW",
        "2016": "3F6xL3Iqp5WDjjDIaBgLWW",
        "2015": "7cqGfXyey0Ty3awvmuIYPK",
    };

    try {
        const results = {};

        // Fetch all playlists in parallel, but only get first 10 tracks for each
        const promises = Object.entries(playlists).map(async ([year, playlistId]) => {
            try {
                const tracks = await getSpotifyPlaylistTracks(playlistId, 10);
                return [year, { tracks, playlistId }];
            } catch (error) {
                functions.logger.error(`Error fetching playlist for ${year}:`, error);
                return [year, { tracks: [], playlistId }];
            }
        });

        const responses = await Promise.allSettled(promises);
        responses.forEach((response) => {
            if (response.status === "fulfilled") {
                const [year, data] = response.value;
                results[year] = data;
            }
        });

        return results;
    } catch (error) {
        functions.logger.error("Error fetching music playlists:", error);
        return {};
    }
}


async function getStravaData() {
    functions.logger.info("Fetching Strava data from RunMusic endpoint...");

    try {
        const response = await axios.get(
            "https://us-central1-runmusic-be.cloudfunctions.net/myLatestWorkout",
        );

        if (response.data.success && response.data.activity) {
            const activity = response.data.activity;

            // Check if activity is longer than 10 minutes and within last 7 days
            const durationMinutes = Math.floor(activity.duration / 60);
            const activityDate = new Date(activity.date);
            const now = new Date();
            const sevenDaysAgo = new Date(now.getTime() - (7 * 24 * 60 * 60 * 1000));

            // Filter out short activities and old activities
            if (durationMinutes < 10 || activityDate < sevenDaysAgo) {
                functions.logger.info(`Activity filtered out: ${durationMinutes}m duration, date: ${activity.date}`);
                return null; // Return null instead of placeholder
            }

            // Format duration from seconds to minutes
            const durationText = `${durationMinutes}m`;

            const activityName = activity.name || activity.type;
            functions.logger.info(`Latest activity: ${activityName}, ${activity.distance}${activity.distanceUnit}`);

            return {
                activity: activity.name || activity.type,
                type: activity.type || null,
                distance: `${activity.distance}${activity.distanceUnit}`,
                duration: durationText,
                date: activity.date,
                stats: response.data.stats,
                fetchedAt: new Date(),
            };
        } else {
            functions.logger.warn("No activity data available from RunMusic endpoint, trying direct Strava API...");
            return await getStravaDataDirect();
        }
    } catch (error) {
        functions.logger.error("Error with RunMusic endpoint, trying direct Strava API:", error);
        return await getStravaDataDirect();
    }
}

async function getStravaDataDirect() {
    functions.logger.info("Fetching Strava data directly from Strava API...");

    try {
        // Get stored Strava tokens
        const stravaDoc = await db.collection("config").doc("strava").get();
        if (!stravaDoc.exists) {
            functions.logger.warn("No Strava tokens found");
            return null;
        }

        const stravaData = stravaDoc.data();
        let accessToken = stravaData.access_token;
        const refreshToken = stravaData.refresh_token;
        const expiresAt = stravaData.expires_at;

        // Check if token needs refresh
        const now = Math.floor(Date.now() / 1000);
        if (expiresAt <= now) {
            functions.logger.info("Strava token expired, refreshing...");

            const clientId = CREDS.strava.clientId;
            const clientSecret = CREDS.strava.clientSecret;

            const refreshResponse = await axios.post("https://www.strava.com/oauth/token", {
                client_id: clientId,
                client_secret: clientSecret,
                refresh_token: refreshToken,
                grant_type: "refresh_token",
            });

            accessToken = refreshResponse.data.access_token;
            const newRefreshToken = refreshResponse.data.refresh_token;
            const newExpiresAt = refreshResponse.data.expires_at;

            // Update stored tokens
            await db.collection("config").doc("strava").update({
                access_token: accessToken,
                refresh_token: newRefreshToken,
                expires_at: newExpiresAt,
                updated_at: new Date(),
            });

            functions.logger.info("Strava token refreshed successfully");
        }

        // Get recent activities
        const activitiesResponse = await axios.get("https://www.strava.com/api/v3/athlete/activities", {
            headers: { "Authorization": `Bearer ${accessToken}` },
            params: {
                per_page: 10,
                after: Math.floor((Date.now() - (7 * 24 * 60 * 60 * 1000)) / 1000), // Last 7 days
            },
        });

        const activities = activitiesResponse.data;
        // Find first activity >10 minutes
        for (const activity of activities) {
            const durationMinutes = Math.floor(activity.moving_time / 60);
            if (durationMinutes >= 10) {
                functions.logger.info(`Found activity: ${activity.name}, ${durationMinutes}m`);

                // Get detailed activity data for kilojoules and other power metrics
                let detailedActivity = null;
                try {
                    const detailResponse = await axios.get(
                        `https://www.strava.com/api/v3/activities/${activity.id}`,
                        {
                            headers: { "Authorization": `Bearer ${accessToken}` },
                        },
                    );
                    detailedActivity = detailResponse.data;
                    const kj = detailedActivity.kilojoules || "N/A";
                    functions.logger.info(`Got detailed activity data with kilojoules: ${kj}`);
                } catch (detailError) {
                    functions.logger.warn(`Failed to get detailed activity data: ${detailError.message}`);
                }

                return {
                    activity: activity.name,
                    type: activity.type,
                    distance: `${(activity.distance / 1000).toFixed(1)}km`,
                    duration: `${durationMinutes}m`,
                    date: activity.start_date,
                    // Add detailed metrics if available
                    kilojoules: detailedActivity?.kilojoules || null,
                    average_watts: detailedActivity?.average_watts || null,
                    weighted_average_watts: detailedActivity?.weighted_average_watts || null,
                    device_watts: detailedActivity?.device_watts || null,
                    // Add location data from detailed activity
                    location_city: detailedActivity?.location_city || null,
                    location_state: detailedActivity?.location_state || null,
                    location_country: detailedActivity?.location_country || null,
                    timezone: detailedActivity?.timezone || null,
                    fetchedAt: new Date(),
                };
            }
        }

        functions.logger.info("No recent activities >10 minutes found");
        return null;
    } catch (error) {
        functions.logger.error("Error with direct Strava API:", error);
        return null;
    }
}

// --- Main Scheduled Function ---

// --- Main Scheduled Function ---

exports.fetchAndStoreData = functions.pubsub.schedule("every 15 minutes").onRun(async (context) => {
// Or use functions.https.onCall or functions.https.onRequest if triggered via HTTP from Cloud Scheduler
// exports.fetchAndStoreDataHttp = functions.https.onRequest(async (req, res) => { // If using HTTP Trigger
// Or use functions.https.onCall or functions.https.onRequest if triggered via HTTP from Cloud Scheduler
// exports.fetchAndStoreDataHttp = functions.https.onRequest(async (req, res) => { // If using HTTP Trigger

    functions.logger.info("Starting data fetch cycle...");

    try {
        // Get daily steps data
        // const stepsDoc = await db.collection("config").doc("daily_steps").get();
        // const dailySteps = stepsDoc.exists ? stepsDoc.data() : null;

        // Fetch data from all sources in parallel
        const [
            spotifyData,
            // whoopData,
            bookData,
            stravaData,
            favoriteRappers,
            musicPlaylists,
            tasteMusicLists,
            podcastEpisodes,
            favoriteReads,
            annualReadingLists,
            thisYearReads,
            spotifyStats,
            latestWritingResult,
            weirdLittleIdeasBuildsResult,
        ] = await Promise.allSettled([
            getSpotifyData(),
            // getWhoopData(), // Commented out - sleep not used in current narrative
            getBookData(),
            getStravaData(),
            getFavoriteRappers(),
            getMusicPlaylists(), // All music playlists for navigation
            getTasteMusicLists(),
            getPodcastEpisodes(),
            getFavoriteReads(),
            getAnnualReadingLists(),
            getThisYearReads(),
            getSpotifyListeningStats(),
            getLatestSubstackPost(),
            getWeirdLittleIdeasBuilds(),
        ]);

        // Extract values from Promise.allSettled results
        const extractValue = (result) => {
            if (result && result.status === "fulfilled") {
                return result.value;
            } else if (result && result.status === "rejected") {
                functions.logger.error("Promise rejected:", result.reason);
                // Return appropriate defaults based on expected type
                // For arrays, return empty array; for objects, return null or empty object
                return [];
            }
            // If result doesn't have status, it's already the value (not from Promise.allSettled)
            return result;
        };

        // Prepare data object to save
        const dataToStore = {
            currentSong: extractValue(spotifyData),
            // sleepStatus: extractValue(whoopData), // Commented out - sleep not used
            currentBook: extractValue(bookData),
            activityData: extractValue(stravaData),
            // dailySteps: dailySteps, // Commented out - steps not used in narrative
            favoriteRappers: extractValue(favoriteRappers) || [],
            musicPlaylists: extractValue(musicPlaylists) || [],
            tasteMusicLists: (() => {
                const val = extractValue(tasteMusicLists);
                return Array.isArray(val) ? val : (val || []);
            })(),
            podcastEpisodes: extractValue(podcastEpisodes) || [],
            favoriteReads: extractValue(favoriteReads),
            annualReadingLists: (() => {
                const val = extractValue(annualReadingLists);
                return Array.isArray(val) ? val : (val || []);
            })(),
            thisYearReads: (() => {
                const val = extractValue(thisYearReads);
                functions.logger.info(`thisYearReads extracted value: ${JSON.stringify(val, null, 2)}`);
                // Ensure it's an object with monthlyReads array
                if (!val || typeof val !== "object") {
                    functions.logger.warn("thisYearReads is not an object, returning default structure");
                    return { type: "thisYear", year: new Date().getFullYear(), monthlyReads: [] };
                }
                return val;
            })(),
            spotifyStats: extractValue(spotifyStats),
            latestWriting: latestWritingResult.status === "fulfilled" ? latestWritingResult.value : null,
            builds: (() => {
                const r = weirdLittleIdeasBuildsResult;
                return r.status === "fulfilled" && Array.isArray(r.value) ? r.value : [];
            })(),
            podcastPlaylistUrl: "https://open.spotify.com/playlist/0kcYF4CGf8G9BlzZSqXHyW",
            lastUpdated: new Date(), // Timestamp of the whole update cycle
        };

        // Get a reference to the document
        const docRef = db.collection("siteData").doc("latest");

        // Write data to Firestore
        await docRef.set(dataToStore);

        if (latestWritingResult.status === "rejected") {
            functions.logger.error("latestWriting fetch rejected:", latestWritingResult.reason);
        }

        functions.logger.info("Successfully fetched and stored data:", dataToStore);
        // If using HTTP Trigger, send a success response
        // res.status(200).send("Data fetched and stored successfully."); // Only for HTTP trigger

        return null; // Required for Pub/Sub triggered functions
    } catch (error) {
        functions.logger.error("Error in fetchAndStoreData:", error);
        // If using HTTP Trigger, send an error response
        // res.status(500).send("Error fetching or storing data."); // Only for HTTP trigger
        return null; // Required for Pub/Sub triggered functions
    }
});

// --- HTTP Function to Serve Data to Frontend ---

exports.getSiteData = functions.https.onRequest(async (req, res) => {
    // Set CORS headers to allow requests from your frontend domain
    // Replace '*' with your actual frontend URL in production for security
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    // Handle preflight requests for CORS
    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    functions.logger.info("getSiteData called - reading from Firestore");

    try {
        const [siteDoc, cityDoc, locationDoc] = await Promise.all([
            db.collection("siteData").doc("latest").get(),
            db.collection("config").doc("current_city").get(),
            db.collection("config").doc("location").get(),
        ]);

        if (!siteDoc.exists) {
            functions.logger.warn("Document siteData/latest does not exist.");
            res.status(404).send("No site data found.");
            return;
        }

        const siteData = siteDoc.data();
        // Merge location/city from config (LocationTracker app + Cosmo)
        const cityData = cityDoc.exists ? cityDoc.data() : null;
        const locationData = locationDoc.exists ? locationDoc.data() : null;
        const currentCity = cityData?.city ?? null;
        const lat = locationData?.lat ?? null;
        const lng = locationData?.lng ?? null;
        const locationUpdatedAt = locationData?.updated_at ?? cityData?.updated_at ?? null;

        const payload = {
            ...siteData,
            currentCity,
            lat,
            lng,
            locationUpdatedAt,
        };

        const thisYearReads = siteData?.thisYearReads;
        const cityLabel = currentCity ?? "none";
        const coordsLabel = (lat != null && lng != null) ? "yes" : "no";
        functions.logger.info(`Serving site data. currentCity: ${cityLabel}, lat/lng: ${coordsLabel}`);
        res.status(200).json(payload);
    } catch (error) {
        functions.logger.error("Error getting site data:", error);
        res.status(500).send("Internal Server Error");
    }
});

// --- OAuth Callback Functions ---

exports.spotifyCallback = functions.https.onRequest(async (req, res) => {
    const { code } = req.query;

    if (!code) {
        res.status(400).send("Authorization code missing");
        return;
    }

    try {
        const clientId = CREDS.spotify.clientId;
        const clientSecret = CREDS.spotify.clientSecret;
        const redirectUri = "https://us-central1-ckubal-homepage-be.cloudfunctions.net/spotifyCallback";

        // Exchange code for tokens
        const tokenResponse = await axios.post("https://accounts.spotify.com/api/token",
            new URLSearchParams({
                grant_type: "authorization_code",
                code: code,
                redirect_uri: redirectUri,
            }), {
                headers: {
                    "Authorization": `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
                    "Content-Type": "application/x-www-form-urlencoded",
                },
            },
        );

        const { refresh_token: refreshToken } = tokenResponse.data;

        // Store refresh token in Firestore
        await db.collection("config").doc("spotify").set({
            refresh_token: refreshToken,
            updated_at: new Date(),
        });

        functions.logger.info("Spotify tokens stored successfully");
        res.send("Spotify connected successfully! You can close this tab.");
    } catch (error) {
        functions.logger.error("Error in Spotify callback:", error);
        res.status(500).send("Error connecting to Spotify");
    }
});

exports.spotifyAuth = functions.https.onRequest(async (req, res) => {
    const clientId = CREDS.spotify.clientId;
    const redirectUri = "https://us-central1-ckubal-homepage-be.cloudfunctions.net/spotifyCallback";
    const scopes = "user-read-currently-playing user-read-recently-played user-top-read";

    const authUrl = "https://accounts.spotify.com/authorize?" +
        `client_id=${clientId}&` +
        "response_type=code&" +
        `redirect_uri=${encodeURIComponent(redirectUri)}&` +
        `scope=${encodeURIComponent(scopes)}`;

    res.redirect(authUrl);
});

// --- Manual Data Refresh Function ---
exports.refreshData = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    functions.logger.info("Manual data refresh triggered");

    try {
        // Get daily steps data
        // const stepsDoc = await db.collection("config").doc("daily_steps").get();
        // const dailySteps = stepsDoc.exists ? stepsDoc.data() : null;

        // Fetch data from all sources in parallel
        const [
            spotifyData,
            // whoopData,
            bookData,
            stravaData,
            favoriteRappers,
            musicPlaylists,
            tasteMusicLists,
            podcastEpisodes,
            favoriteReads,
            annualReadingLists,
            thisYearReads,
            spotifyStats,
            latestWritingResult,
            weirdLittleIdeasBuildsResult,
        ] = await Promise.allSettled([
            getSpotifyData(),
            // getWhoopData(), // Commented out - sleep not used in current narrative
            getBookData(),
            getStravaData(),
            getFavoriteRappers(),
            getMusicPlaylists(), // All music playlists for navigation
            getTasteMusicLists(),
            getPodcastEpisodes(),
            getFavoriteReads(),
            getAnnualReadingLists(),
            getThisYearReads(),
            getSpotifyListeningStats(),
            getLatestSubstackPost(),
            getWeirdLittleIdeasBuilds(),
        ]);

        // Extract values from Promise.allSettled results
        const extractValue = (result) => {
            if (result && result.status === "fulfilled") {
                return result.value;
            } else if (result && result.status === "rejected") {
                functions.logger.error("Promise rejected:", result.reason);
                // Return appropriate defaults based on expected type
                // For arrays, return empty array; for objects, return null or empty object
                return [];
            }
            // If result doesn't have status, it's already the value (not from Promise.allSettled)
            return result;
        };

        // Prepare data object to save
        const dataToStore = {
            currentSong: extractValue(spotifyData),
            // sleepStatus: extractValue(whoopData), // Commented out - sleep not used
            currentBook: extractValue(bookData),
            activityData: extractValue(stravaData),
            // dailySteps: dailySteps, // Commented out - steps not used in narrative
            favoriteRappers: extractValue(favoriteRappers) || [],
            musicPlaylists: extractValue(musicPlaylists) || [],
            tasteMusicLists: (() => {
                const val = extractValue(tasteMusicLists);
                return Array.isArray(val) ? val : (val || []);
            })(),
            podcastEpisodes: extractValue(podcastEpisodes) || [],
            favoriteReads: extractValue(favoriteReads),
            annualReadingLists: (() => {
                const val = extractValue(annualReadingLists);
                return Array.isArray(val) ? val : (val || []);
            })(),
            thisYearReads: (() => {
                const val = extractValue(thisYearReads);
                functions.logger.info(`thisYearReads extracted value: ${JSON.stringify(val, null, 2)}`);
                // Ensure it's an object with monthlyReads array
                if (!val || typeof val !== "object") {
                    functions.logger.warn("thisYearReads is not an object, returning default structure");
                    return { type: "thisYear", year: new Date().getFullYear(), monthlyReads: [] };
                }
                return val;
            })(),
            spotifyStats: extractValue(spotifyStats),
            latestWriting: latestWritingResult.status === "fulfilled" ? latestWritingResult.value : null,
            builds: (() => {
                const r = weirdLittleIdeasBuildsResult;
                return r.status === "fulfilled" && Array.isArray(r.value) ? r.value : [];
            })(),
            podcastPlaylistUrl: "https://open.spotify.com/playlist/0kcYF4CGf8G9BlzZSqXHyW",
            lastUpdated: new Date(), // Timestamp of the whole update cycle
        };

        // Get a reference to the document
        const docRef = db.collection("siteData").doc("latest");

        // Write data to Firestore
        await docRef.set(dataToStore);

        if (latestWritingResult.status === "rejected") {
            functions.logger.error("latestWriting fetch rejected:", latestWritingResult.reason);
        }

        functions.logger.info("Manual data refresh successful:", dataToStore);
        res.status(200).json({ success: true, message: "Data refreshed successfully", data: dataToStore });
    } catch (error) {
        functions.logger.error("Error in manual data refresh:", error);
        res.status(500).json({ success: false, error: "Error refreshing data" });
    }
});

/* ---------------------------------------------------------------------------
   DISABLED 2026-11-04: unauthenticated write endpoints for the retired iOS
   location/health tracker (updateLocation, updateCity, saveFCMToken,
   sendLocationTrackerSilentPush, updateSteps, updateHealth, getHealthData,
   configureGoogleSheets). Anyone on the internet could POST to them. To bring
   one back, uncomment it and add an auth check (e.g. a shared secret header).

// --- Location Update Function ---
exports.updateLocation = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const { lat, lng } = req.body;

        if (!lat || !lng) {
            res.status(400).send("Missing lat/lng coordinates");
            return;
        }

        // Store location data
        await db.collection("config").doc("location").set({
            lat: parseFloat(lat),
            lng: parseFloat(lng),
            updated_at: new Date(),
        });

        functions.logger.info(`Location updated: ${lat}, ${lng}`);
        res.status(200).json({ success: true, message: "Location updated" });
    } catch (error) {
        functions.logger.error("Error updating location:", error);
        res.status(500).send("Error updating location");
    }
});

// Simple city name update function for mobile app
exports.updateCity = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const { city } = req.body;

        if (!city) {
            res.status(400).send("Missing city name");
            return;
        }

        // Store city name
        await db.collection("config").doc("current_city").set({
            city: city.toLowerCase(),
            updated_at: new Date(),
        });

        functions.logger.info(`City updated: ${city}`);
        res.status(200).json({ success: true, message: "City updated", city });
    } catch (error) {
        functions.logger.error("Error updating city:", error);
        res.status(500).send("Error updating city");
    }
});

// Save FCM token from LocationTracker iOS app (for silent push to wake app and sync health/location)
exports.saveFCMToken = functions.https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }
    if (req.method !== "POST") {
        res.status(405).send("Method not allowed");
        return;
    }

    try {
        const { token } = req.body;
        if (!token || typeof token !== "string") {
            res.status(400).send("Missing or invalid token");
            return;
        }
        await db.collection("config").doc("fcm_token").set({
            token: token.trim(),
            updated_at: new Date(),
        });
        functions.logger.info("FCM token saved for LocationTracker");
        res.status(200).json({ success: true });
    } catch (error) {
        functions.logger.error("Error saving FCM token:", error);
        res.status(500).send("Error saving token");
    }
});

// Send silent push to LocationTracker app every 20 min so it can sync health + location without user opening app
exports.sendLocationTrackerSilentPush = functions.pubsub.schedule("every 20 minutes").onRun(async () => {
    const doc = await db.collection("config").doc("fcm_token").get();
    if (!doc.exists) {
        functions.logger.info("No FCM token for LocationTracker, skipping silent push");
        return null;
    }
    const fcmToken = doc.data().token;
    if (!fcmToken) {
        return null;
    }
    const message = {
        data: { sync: "1" },
        token: fcmToken,
        apns: {
            headers: { "apns-priority": "5" },
            payload: {
                aps: { "content-available": 1 },
            },
        },
        android: {
            priority: "normal",
            data: { sync: "1" },
        },
    };
    try {
        await admin.messaging().send(message);
        functions.logger.info("LocationTracker silent push sent");
    } catch (err) {
        functions.logger.warn("LocationTracker silent push failed:", err.message);
    }
    return null;
});

// Step count update function for iOS app
exports.updateSteps = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const { steps, date } = req.body;

        if (steps === undefined || steps === null) {
            res.status(400).send("Missing steps count");
            return;
        }

        const stepData = {
            steps: parseInt(steps),
            date: date || new Date().toISOString().split("T")[0], // Use YYYY-MM-DD format
            updated_at: new Date(),
        };

        // Store steps for today
        await db.collection("config").doc("daily_steps").set(stepData);

        functions.logger.info(`Steps updated: ${steps} for ${stepData.date}`);
        res.status(200).json({ success: true, message: "Steps updated", steps: stepData.steps });
    } catch (error) {
        functions.logger.error("Error updating steps:", error);
        res.status(500).send("Error updating steps");
    }
});

// --- Health Data (Apple Health) — written by LocationTracker iOS app, consumed by getHealthData/Cosmo ---
exports.updateHealth = functions.https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const { days } = req.body;
        if (!days || !Array.isArray(days)) {
            res.status(400).send("Missing or invalid days array");
            return;
        }

        const batch = db.batch();
        const now = new Date();
        for (const day of days) {
            const dateStr = day.date;
            if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;
            const ref = db.collection("health").doc(dateStr);
            const data = {
                updatedAt: now,
            };
            if (day.steps != null) data.steps = Math.round(Number(day.steps));
            if (day.sleepHours != null) data.sleepHours = Number(day.sleepHours);
            if (day.heartRateAvg != null) data.heartRateAvg = Number(day.heartRateAvg);
            if (day.activeCalories != null) data.activeCalories = Math.round(Number(day.activeCalories));
            if (day.dietaryCalories != null) data.dietaryCalories = Math.round(Number(day.dietaryCalories));
            if (day.exerciseMinutes != null) data.exerciseMinutes = Math.round(Number(day.exerciseMinutes));
            if (day.standHours != null) data.standHours = Math.round(Number(day.standHours));
            if (Array.isArray(day.workouts)) data.workouts = day.workouts;
            batch.set(ref, data, { merge: true });
        }
        await batch.commit();
        functions.logger.info(`Health updated: ${days.length} days`);
        res.status(200).json({ success: true, message: "Health updated", days: days.length });
    } catch (error) {
        functions.logger.error("Error updating health:", error);
        res.status(500).send("Error updating health");
    }
});

exports.getHealthData = functions.https.onRequest(async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const snapshot = await db.collection("health").get();
        const daysById = {};
        const workouts = [];
        let updatedAt = null;

        snapshot.docs.forEach((doc) => {
            const d = doc.data();
            const date = doc.id;
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
            const dayOut = { date };
            if (d.steps != null) dayOut.steps = d.steps;
            if (d.sleepHours != null) dayOut.sleepHours = d.sleepHours;
            if (d.heartRateAvg != null) dayOut.heartRateAvg = d.heartRateAvg;
            if (d.activeCalories != null) dayOut.activeCalories = d.activeCalories;
            if (d.dietaryCalories != null) dayOut.dietaryCalories = d.dietaryCalories;
            if (d.exerciseMinutes != null) dayOut.exerciseMinutes = d.exerciseMinutes;
            if (d.standHours != null) dayOut.standHours = d.standHours;
            daysById[date] = dayOut;
            const ts = d.updatedAt && (d.updatedAt.toDate ? d.updatedAt.toDate() : d.updatedAt);
            if (ts && (!updatedAt || ts > updatedAt)) updatedAt = ts;
            if (Array.isArray(d.workouts)) {
                d.workouts.forEach((w) => {
                    workouts.push({
                        date,
                        name: w.name ?? "Workout",
                        durationMinutes: w.durationMinutes ?? 0,
                        activeCalories: w.activeCalories,
                        distance: w.distance,
                    });
                });
            }
        });

        const sortedDates = Object.keys(daysById).sort();
        const days = sortedDates.map((d) => daysById[d]);

        res.status(200).json({
            updatedAt: updatedAt ? updatedAt.toISOString() : null,
            days,
            workouts,
        });
    } catch (error) {
        functions.logger.error("Error getting health data:", error);
        res.status(500).json({ error: "Error getting health data" });
    }
});

// Configure Google Sheets for book data
exports.configureGoogleSheets = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const { spreadsheet_id: spreadsheetId, range = "A1:B1" } = req.body;

        if (!spreadsheetId) {
            res.status(400).send("Missing spreadsheet_id");
            return;
        }

        // Store Google Sheets configuration
        await db.collection("config").doc("google_sheets").set({
            spreadsheet_id: spreadsheetId,
            range,
            updated_at: new Date(),
        });

        res.status(200).send("Google Sheets configured successfully");
    } catch (error) {
        functions.logger.error("Error configuring Google Sheets:", error);
        res.status(500).send("Failed to configure Google Sheets");
    }
});
--------------------------------------------------------------------------- */

// Strava OAuth callback handler - accepts code from external redirect
exports.stravaExchangeToken = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    const { code } = req.body;

    if (!code) {
        res.status(400).json({ error: "Authorization code missing" });
        return;
    }

    try {
        const clientId = CREDS.strava.clientId;
        const clientSecret = CREDS.strava.clientSecret;

        // Exchange code for tokens
        const tokenResponse = await axios.post("https://www.strava.com/oauth/token", {
            client_id: clientId,
            client_secret: clientSecret,
            code: code,
            grant_type: "authorization_code",
        });

        const { access_token: accessToken, refresh_token: refreshToken, expires_at: expiresAt } = tokenResponse.data;

        // Store tokens in Firestore
        await db.collection("config").doc("strava").set({
            access_token: accessToken,
            refresh_token: refreshToken,
            expires_at: expiresAt,
            athlete_id: tokenResponse.data.athlete.id,
            updated_at: new Date(),
        });

        functions.logger.info("Strava connected successfully");
        res.status(200).json({ success: true, message: "Strava connected successfully" });
    } catch (error) {
        functions.logger.error("Strava OAuth error:", error);
        res.status(500).json({ error: "Failed to connect Strava" });
    }
});

// Legacy callback (keeping for compatibility)
exports.stravaCallback = functions.https.onRequest(async (req, res) => {
    const { code } = req.query;

    if (!code) {
        res.status(400).send("Authorization code missing");
        return;
    }

    try {
        const clientId = CREDS.strava.clientId;
        const clientSecret = CREDS.strava.clientSecret;

        // Exchange code for tokens
        const tokenResponse = await axios.post("https://www.strava.com/oauth/token", {
            client_id: clientId,
            client_secret: clientSecret,
            code: code,
            grant_type: "authorization_code",
        });

        const { access_token: accessToken, refresh_token: refreshToken, expires_at: expiresAt } = tokenResponse.data;

        // Store tokens in Firestore
        await db.collection("config").doc("strava").set({
            access_token: accessToken,
            refresh_token: refreshToken,
            expires_at: expiresAt,
            athlete_id: tokenResponse.data.athlete.id,
            updated_at: new Date(),
        });

        functions.logger.info("Strava connected successfully");

        res.status(200).send(`
            <html>
                <body style="font-family: system-ui; padding: 20px; background: #0a0a0a; color: #fff;">
                    <h2>Strava Connected Successfully!</h2>
                    <p>You can close this window and return to your homepage.</p>
                    <script>setTimeout(() => window.close(), 3000);</script>
                </body>
            </html>
        `);
    } catch (error) {
        functions.logger.error("Strava OAuth error:", error);
        res.status(500).send("Failed to connect Strava");
    }
});

// Strava auth URL generator
exports.getStravaAuthUrl = functions.https.onRequest((req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    const clientId = CREDS.strava.clientId;

    if (!clientId) {
        res.status(500).send("Strava not configured");
        return;
    }

    const redirectUri = "https://us-central1-ckubal-homepage-be.cloudfunctions.net/stravaCallback";
    const scope = "activity:read";

    const authUrl = `https://www.strava.com/oauth/authorize?client_id=${clientId}` +
        `&response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${scope}`;

    res.json({ authUrl });
});

// WHOOP OAuth callback
exports.whoopCallback = functions.https.onRequest(async (req, res) => {
    const { code } = req.query;

    if (!code) {
        res.status(400).send("Authorization code missing");
        return;
    }

    try {
        const clientId = CREDS.whoop.clientId;
        const clientSecret = CREDS.whoop.clientSecret;
        const redirectUri = "https://us-central1-ckubal-homepage-be.cloudfunctions.net/whoopCallback";

        // Exchange code for tokens
        const tokenResponse = await axios.post("https://api.prod.whoop.com/oauth/oauth2/token",
            new URLSearchParams({
                grant_type: "authorization_code",
                code: code,
                redirect_uri: redirectUri,
                client_id: clientId,
                client_secret: clientSecret,
            }), {
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                },
            });

        const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = tokenResponse.data;

        // Store tokens in Firestore (WHOOP may not return refresh_token)
        const tokenData = {
            access_token: accessToken,
            expires_at: Math.floor(Date.now() / 1000) + expiresIn,
            updated_at: new Date(),
        };

        if (refreshToken) {
            tokenData.refresh_token = refreshToken;
        }

        await db.collection("config").doc("whoop").set(tokenData);

        functions.logger.info("WHOOP connected successfully");

        res.status(200).send(`
            <html>
                <body style="font-family: system-ui; padding: 20px; background: #0a0a0a; color: #fff;">
                    <h2>WHOOP Connected Successfully!</h2>
                    <p>You can close this window and return to your homepage.</p>
                    <script>setTimeout(() => window.close(), 3000);</script>
                </body>
            </html>
        `);
    } catch (error) {
        functions.logger.error("WHOOP OAuth error:", error);
        res.status(500).send("Failed to connect WHOOP");
    }
});

// WHOOP auth URL generator
exports.getWhoopAuthUrl = functions.https.onRequest((req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    const clientId = CREDS.whoop.clientId;

    if (!clientId) {
        res.status(500).send("WHOOP not configured");
        return;
    }

    const redirectUri = "https://us-central1-ckubal-homepage-be.cloudfunctions.net/whoopCallback";
    const scope = "read:recovery read:sleep read:workout read:profile";

    const authUrl = "https://api.prod.whoop.com/oauth/oauth2/auth?" +
        "response_type=code" +
        `&client_id=${clientId}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&scope=${encodeURIComponent(scope)}` +
        "&state=homepage-auth";

    res.json({ authUrl });
});

// WHOOP webhook handler for v2
exports.whoopWebhook = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const { type, data } = req.body;

        functions.logger.info("WHOOP webhook received:", { type, data });

        // Handle different webhook event types
        if (type === "recovery.updated") {
            // Trigger data refresh when recovery data is updated
            functions.logger.info("Recovery data updated, triggering refresh");

            // You could trigger the fetchAndStoreData function here
            // or update specific data in Firestore
        }

        res.status(200).json({ received: true });
    } catch (error) {
        functions.logger.error("WHOOP webhook error:", error);
        res.status(500).json({ error: "Webhook processing failed" });
    }
});

// Export annual reading lists function for direct access
exports.getAnnualReadingLists = functions.https.onRequest(async (req, res) => {
    // Set CORS headers
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
    }

    try {
        const annualLists = await getAnnualReadingLists();
        res.status(200).json(annualLists);
    } catch (error) {
        functions.logger.error("Error in getAnnualReadingLists endpoint:", error);
        res.status(500).json({ error: "Failed to fetch annual reading lists" });
    }
});

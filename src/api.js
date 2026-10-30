import { upload } from "@vercel/blob/client";
import { getAccessToken, forgetAccessToken } from "./auth.js";

async function apiFetch(path, options = {}) {
    async function send() {
        const token = await getAccessToken();

        return fetch(path, {
            ...options,
            headers: {
                ...(options.body ? { "Content-Type": "application/json" } : {}),
                Authorization: `Bearer ${token}`,
                ...options.headers
            }
        });
    }

    let response = await send();

    // A refused token (e.g. the cached one went stale) gets one retry with
    // a freshly fetched token before giving up.
    if (response.status === 401) {
        forgetAccessToken();
        response = await send();
    }

    if (response.status === 204) {
        return null;
    }

    const data = await response.json().catch(function() {
        return null;
    });

    if (!response.ok) {
        // The status lets callers tell a refusal (4xx) from a failure worth
        // retrying; a network failure throws from fetch() with none.
        throw Object.assign(
            new Error((data && data.error) || `Request failed with status ${response.status}`),
            { status: response.status }
        );
    }

    return data;
}

function toCampaign(row) {
    return {
        id: row.id,
        name: row.name,
        mapImageUrl: row.map_image_url,
        game: row.game,
        partyName: row.party_name,
        createdAt: row.created_at,
        role: row.role,
        notes: [],
        drafts: [],
        mapPins: []
    };
}

function toNote(row) {
    return {
        id: row.id,
        campaignId: row.campaign_id,
        title: row.title,
        description: row.description,
        content: row.content,
        category: row.category,
        parentId: row.parent_id,
        completed: row.completed,
        sortOrder: row.sort_order,
        avatarUrl: row.avatar_url,
        playedBy: row.played_by,
        inParty: row.in_party,
        ownedBy: row.owned_by,
        draftOf: row.draft_of,
        mapImageUrl: row.map_image_url
    };
}

// A territory's points column holds a list of shapes (each a list of
// { x, y } points), e.g. a mainland plus islands. Territories saved before
// multi-shape support hold a single flat list - wrapped here as one shape.
function toShapes(points) {
    if (!Array.isArray(points) || points.length === 0) {
        return null;
    }

    return Array.isArray(points[0]) ? points : [points];
}

function toPin(row) {
    return {
        id: row.id,
        campaignId: row.campaign_id,
        noteId: row.note_id,
        x: row.x,
        y: row.y,
        color: row.color,
        shapes: toShapes(row.points),
        level: row.level || null,
        // The location whose own map this pin is on; null for the world map.
        mapNoteId: row.map_note_id || null
    };
}

export async function listCampaigns() {
    const rows = await apiFetch("/api/campaigns");
    return rows.map(toCampaign);
}

export async function createCampaign(name, game) {
    const row = await apiFetch("/api/campaigns", {
        method: "POST",
        body: JSON.stringify({ name, game })
    });
    return toCampaign(row);
}

// Creates a whole campaign from an import (see src/importers/) in one
// request: { name, game, notes: [{ id, title, description, content,
// category, parentId, completed }] }.
export async function importCampaign(payload) {
    const row = await apiFetch("/api/campaigns", {
        method: "POST",
        body: JSON.stringify(payload)
    });
    return toCampaign(row);
}

export async function setCampaignGame(campaignId, game) {
    const row = await apiFetch(`/api/campaigns/${campaignId}`, {
        method: "PATCH",
        body: JSON.stringify({ game })
    });
    return toCampaign(row);
}

export async function setCampaignPartyName(campaignId, partyName) {
    const row = await apiFetch(`/api/campaigns/${campaignId}`, {
        method: "PATCH",
        body: JSON.stringify({ partyName })
    });
    return toCampaign(row);
}

export async function renameCampaign(campaignId, name) {
    const row = await apiFetch(`/api/campaigns/${campaignId}`, {
        method: "PATCH",
        body: JSON.stringify({ name })
    });
    return toCampaign(row);
}

// Both need the owner to have typed the confirmation phrase, which the
// server checks again (see api/_lib/confirm.js).
export async function deleteCampaign(campaignId, confirmation) {
    await apiFetch(`/api/campaigns/${campaignId}`, {
        method: "DELETE",
        body: JSON.stringify({ confirmation })
    });
}

export async function transferCampaign(campaignId, userId, confirmation) {
    return apiFetch(`/api/campaigns/${campaignId}`, {
        method: "POST",
        body: JSON.stringify({ action: "transfer", userId, confirmation })
    });
}

export async function setCampaignMapImage(campaignId, mapImageUrl) {
    const row = await apiFetch(`/api/campaigns/${campaignId}`, {
        method: "PATCH",
        body: JSON.stringify({ mapImageUrl })
    });
    return toCampaign(row);
}

// Uploads directly from the browser to Vercel Blob (bypassing the ~4.5MB
// serverless function body limit), then persists the resulting URL via the
// normal campaign PATCH route (which also cleans up the old blob, if any).
export async function uploadCampaignMapImage(campaignId, imageBlob) {
    const token = await getAccessToken();

    const uploaded = await upload(`campaign-maps/${campaignId}.jpg`, imageBlob, {
        access: "public",
        handleUploadUrl: `/api/campaigns/${campaignId}/map-upload`,
        clientPayload: JSON.stringify({ token })
    });

    return setCampaignMapImage(campaignId, uploaded.url);
}

// Returns { notes, drafts }: drafts (the caller's own unsaved notes - the
// server never sends anyone else's) are kept apart so they don't show up as
// real notes in link pickers, parent lists, counts, etc.
export async function listNotes(campaignId) {
    const rows = await apiFetch(`/api/campaigns/${campaignId}/notes`);
    const notes = [];
    const drafts = [];

    rows.forEach(function(row) {
        (row.draft_by ? drafts : notes).push(toNote(row));
    });

    return { notes, drafts };
}

// The ids of the caller's favourite (starred) notes in a campaign.
export async function listFavourites(campaignId) {
    return apiFetch(`/api/campaigns/${campaignId}/notes?favourites`);
}

export async function setFavourite(campaignId, noteId, favourite) {
    await apiFetch(`/api/campaigns/${campaignId}/notes?favourite=${noteId}`, {
        method: favourite ? "PUT" : "DELETE"
    });
}

// Saves (creates or updates) a draft - see src/drafts.js: { id, title,
// description, content, category, parentId, completed, draftOf }, where id
// is generated by the client and draftOf is the existing note it holds
// changes to (or null). Remove one with deleteNote(), like any note.
// `keepalive` lets the request finish while the page is being closed.
export async function saveDraft(campaignId, draft, { keepalive = false } = {}) {
    const row = await apiFetch(`/api/campaigns/${campaignId}/notes`, {
        method: "POST",
        body: JSON.stringify({ ...draft, draft: true }),
        keepalive
    });
    return toNote(row);
}

export async function createNote(campaignId, note) {
    const row = await apiFetch(`/api/campaigns/${campaignId}/notes`, {
        method: "POST",
        body: JSON.stringify(note)
    });
    return toNote(row);
}

// Imports notes into an existing campaign in one request (see
// src/importers/mergeImport.js): { notes: [new notes, as for
// importCampaign()], overwrites: [{ id, title, description, content,
// completed }] }. Returns { importedNotes, overwrittenNotes } counts.
export async function importNotes(campaignId, payload) {
    return apiFetch(`/api/campaigns/${campaignId}/notes`, {
        method: "POST",
        body: JSON.stringify(payload)
    });
}

export async function updateNote(noteId, fields) {
    const row = await apiFetch(`/api/notes/${noteId}`, {
        method: "PATCH",
        body: JSON.stringify(fields)
    });
    return toNote(row);
}

export async function deleteNote(noteId, { keepalive = false } = {}) {
    await apiFetch(`/api/notes/${noteId}`, { method: "DELETE", keepalive });
}

// Mirrors uploadCampaignMapImage() above — see its comment.
export async function uploadNoteAvatar(noteId, imageBlob) {
    const token = await getAccessToken();

    const uploaded = await upload(`note-avatars/${noteId}.jpg`, imageBlob, {
        access: "public",
        handleUploadUrl: `/api/notes/${noteId}/avatar-upload`,
        clientPayload: JSON.stringify({ token })
    });

    return updateNote(noteId, { avatarUrl: uploaded.url });
}

// A location's own map - same upload route as avatars (see
// api/notes/[id]/avatar-upload.js), saved via the note PATCH.
export async function uploadNoteMap(noteId, imageBlob) {
    const token = await getAccessToken();

    const uploaded = await upload(`note-maps/${noteId}.jpg`, imageBlob, {
        access: "public",
        handleUploadUrl: `/api/notes/${noteId}/avatar-upload`,
        clientPayload: JSON.stringify({ token })
    });

    return updateNote(noteId, { mapImageUrl: uploaded.url });
}

// Account preferences that follow you between devices: { theme }, where
// theme is "dark", "light" or null (never chosen). They live on the
// campaigns route - see api/_lib/userSettings.js.
export async function getSettings() {
    return apiFetch("/api/campaigns?view=settings");
}

export async function updateSettings(settings) {
    return apiFetch("/api/campaigns", {
        method: "PATCH",
        body: JSON.stringify(settings)
    });
}

export async function listPins(campaignId) {
    const rows = await apiFetch(`/api/campaigns/${campaignId}/pins`);
    return rows.map(toPin);
}

export async function createPin(campaignId, pin) {
    const row = await apiFetch(`/api/campaigns/${campaignId}/pins`, {
        method: "POST",
        body: JSON.stringify(pin)
    });
    return toPin(row);
}

export async function updateTerritoryShapes(campaignId, pinId, shapes) {
    const row = await apiFetch(`/api/campaigns/${campaignId}/pins?pinId=${pinId}`, {
        method: "PATCH",
        body: JSON.stringify({ points: shapes })
    });
    return toPin(row);
}

export async function setPinColor(campaignId, pinId, color) {
    const row = await apiFetch(`/api/campaigns/${campaignId}/pins?pinId=${pinId}`, {
        method: "PATCH",
        body: JSON.stringify({ color })
    });
    return toPin(row);
}

export async function deletePin(campaignId, pinId) {
    await apiFetch(`/api/campaigns/${campaignId}/pins?pinId=${pinId}`, { method: "DELETE" });
}

export async function getCampaignMembers(campaignId) {
    return apiFetch(`/api/campaigns/${campaignId}/members`);
}

export async function setCampaignMemberRole(campaignId, userId, role) {
    return apiFetch(`/api/campaigns/${campaignId}/members`, {
        method: "PATCH",
        body: JSON.stringify({ userId, role })
    });
}

export async function removeCampaignMember(campaignId, userId) {
    await apiFetch(`/api/campaigns/${campaignId}/members?userId=${userId}`, { method: "DELETE" });
}

// Creates (or, while still valid, reuses) this campaign's invite link.
// POSTs to the members route rather than its own /invite route - see the
// comment in api/campaigns/[id]/members.js.
export async function getCampaignInvite(campaignId) {
    const invite = await apiFetch(`/api/campaigns/${campaignId}/members`, { method: "POST" });
    return { token: invite.token, expiresAt: invite.expiresAt };
}

// Unauthenticated on purpose (see api/invites/[token].js): fetched before
// sign-up/sign-in, so it can't go through apiFetch(), which always attaches
// a bearer token from an existing session.
export async function getInvitePreview(token) {
    const response = await fetch(`/api/invites/${token}`);
    const data = await response.json().catch(function() {
        return null;
    });

    if (!response.ok) {
        throw new Error((data && data.error) || "This invite link is invalid or has expired.");
    }

    return { campaignId: data.campaignId, campaignName: data.campaignName };
}

export async function acceptInvite(token) {
    const data = await apiFetch(`/api/invites/${token}`, { method: "POST" });
    return { campaignId: data.campaignId };
}

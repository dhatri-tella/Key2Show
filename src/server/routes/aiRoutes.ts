import { Router } from 'express';
import { getGeminiClient, mapThinkingLevel } from '../gemini.ts';
import { optionalFirebaseAuth, type FirebaseAuthRequest } from '../../middleware/auth.ts';
import { appendChatTurn } from '../../db/users.ts';
import { db } from '../db.ts';
import {
  extractMapsSources,
  extractWebSources,
  isTransientGeminiAvailabilityError,
  resolveAiMode,
  resolveRolePreset,
} from '../../utils/aiHelpers.ts';

export const aiRoutes = Router();

function getCatalogSnapshot(city: string): string {
  const movies = db
    .prepare(`
      SELECT title, genre_json, language, release_year, rating, base_price, source_mode, last_synced_at
      FROM movies
      WHERE published = 1
      ORDER BY featured DESC, updated_at DESC
      LIMIT 12
    `)
    .all() as Record<string, unknown>[];
  const theatres = db
    .prepare(`
      SELECT name, location, city, rating, formats_json
      FROM theatres
      WHERE city = ?
      ORDER BY featured DESC, rating DESC
      LIMIT 8
    `)
    .all(city) as Record<string, unknown>[];
  const events = db
    .prepare(`
      SELECT title, category, venue, city, event_date, event_time, price
      FROM events
      WHERE published = 1 AND city = ?
      ORDER BY rowid DESC
      LIMIT 8
    `)
    .all(city) as Record<string, unknown>[];
  const shows = db
    .prepare(`
      SELECT m.title AS movie, t.name AS theatre, t.city, s.show_date, s.show_time, s.format,
        s.base_price,
        (SELECT COUNT(*) FROM show_seats ss
          WHERE ss.show_id = s.id AND ss.status = 'AVAILABLE') AS available_seats
      FROM shows s
      JOIN movies m ON m.id = s.movie_id
      JOIN theatres t ON t.id = s.theatre_id
      WHERE s.status = 'ACTIVE' AND m.published = 1 AND s.show_date >= date('now') AND t.city = ?
      ORDER BY s.show_date, s.show_time
      LIMIT 12
    `)
    .all(city) as Record<string, unknown>[];

  return JSON.stringify({
    snapshotCreatedAt: new Date().toISOString(),
    movies,
    theatres,
    events,
    upcomingShows: shows,
  });
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return { status: 503, message: raw };
  }
  if (isTransientGeminiAvailabilityError(err)) {
    return {
      status: 503,
      message: 'The AI service is temporarily busy. Please try again in a moment.',
    };
  }
  if (raw.includes('429') || raw.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message: 'Gemini or Google Search quota reached. Wait before retrying or check Google AI Studio rate limits and billing.',
    };
  }
  if (raw.includes('403') || raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID')) {
    return {
      status: 403,
      message: 'Gemini API key permission denied or invalid. Please check Settings > Secrets.',
    };
  }
  return { status: 500, message: raw || 'Gemini request failed.' };
}

// Multi-turn Gemini Chat with model routing, role presets, optional grounding, and Cloud SQL persistence
aiRoutes.post('/chat', optionalFirebaseAuth, async (req: FirebaseAuthRequest, res) => {
  try {
    const {
      message,
      history,
      mode,
      rolePreset,
      city,
      latLng,
      sessionId,
      contextSummary,
    } = req.body ?? {};

    const cleanMessage = String(message ?? '').trim();
    if (!cleanMessage) {
      res.status(400).json({ error: 'Message text is required.' });
      return;
    }

    const modeDef = resolveAiMode(mode);
    const preset = resolveRolePreset(rolePreset);
    const ai = getGeminiClient();

    const formattedHistory = Array.isArray(history)
      ? history
          .filter(
            (turn) =>
              turn &&
              (turn.role === 'user' || turn.role === 'model') &&
              typeof turn.text === 'string' &&
              turn.text.trim().length > 0
          )
          .slice(-16)
          .map((turn) => ({
            role: turn.role as 'user' | 'model',
            parts: [{ text: String(turn.text) }],
          }))
      : [];

    const activeCity = String(city ?? 'Hyderabad').slice(0, 80);
    const cityContext = `Active user city on Key2Show: ${activeCity}.`;
    const extraContext = contextSummary ? `Platform context: ${String(contextSummary)}` : '';
    const today = new Date().toISOString();
    const catalogSnapshot = getCatalogSnapshot(activeCity);
    const liveDataInstruction =
      modeDef.tool === 'googleMaps'
        ? `Current date and time: ${today}. Use Google Maps grounding for current venue and nearby-place information.`
        : `Current date and time: ${today}. Use Google Search for current or changing facts such as latest news, release information, reviews, event details, schedules, availability, and prices. Prefer recent sources, distinguish confirmed facts from reports, and include source links via grounding. Use the Key2Show catalog snapshot for the app's own current listings and inventory; do not invent showtimes or seat availability. Clearly state when the app has no matching listing.`;
    const appDataContext = `Key2Show live catalog snapshot for ${activeCity} (JSON; generated at ${today}): ${catalogSnapshot}`;
    const personaInstruction =
      'Your name is MR. Jag. Introduce yourself as MR. Jag when appropriate and answer naturally as Key2Show’s friendly movie and events assistant.';
    const systemInstruction = [
      personaInstruction,
      preset.systemInstruction,
      cityContext,
      extraContext,
      appDataContext,
      liveDataInstruction,
    ]
      .filter(Boolean)
      .join('\n');

    const config: Record<string, unknown> = {
      systemInstruction,
    };

    const thinkingLevel = mapThinkingLevel(modeDef.thinkingLevel);
    if (thinkingLevel && modeDef.model === 'gemini-4-hydrogen') {
      config.thinkingConfig = { thinkingLevel };
    }

    // Keep Maps and Search separate; every non-Maps chat gets live web grounding.
    if (modeDef.tool === 'googleSearch') {
      config.tools = [{ googleSearch: {} }];
    } else if (modeDef.tool === 'googleMaps') {
      config.tools = [{ googleMaps: {} }];
      if (
        latLng &&
        typeof latLng.latitude === 'number' &&
        typeof latLng.longitude === 'number'
      ) {
        config.toolConfig = {
          retrievalConfig: {
            latLng: {
              latitude: latLng.latitude,
              longitude: latLng.longitude,
            },
          },
        };
      }
    } else {
      config.tools = [{ googleSearch: {} }];
    }

    let responseModel = modeDef.model;
    const response = await (async () => {
      const chat = ai.chats.create({
        model: modeDef.model,
        history: formattedHistory,
        config,
      });

      try {
        return await chat.sendMessage({ message: cleanMessage });
      } catch (err) {
        if (modeDef.tool || modeDef.model !== 'gemini-4-hydrogen' || !isTransientGeminiAvailabilityError(err)) {
          throw err;
        }

        responseModel = resolveAiMode('fast').model;
        const fallbackConfig = { ...config };
        delete fallbackConfig.thinkingConfig;
        const fallbackChat = ai.chats.create({
          model: responseModel,
          history: formattedHistory,
          config: fallbackConfig,
        });
        return fallbackChat.sendMessage({ message: cleanMessage });
      }
    })();
    const text = response.text?.trim();
    if (!text) {
      throw new Error('The AI service returned an empty answer. Please retry your question.');
    }
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
    const webSources = modeDef.tool !== 'googleMaps' ? extractWebSources(chunks) : [];
    const mapsSources = modeDef.tool === 'googleMaps' ? extractMapsSources(chunks) : [];

    let savedSessionId: number | null = typeof sessionId === 'number' ? sessionId : null;
    if (req.firebaseUser) {
      try {
        savedSessionId = await appendChatTurn({
          uid: req.firebaseUser.uid,
          email: req.firebaseUser.email || '',
          displayName:
            typeof req.firebaseUser.name === 'string' ? req.firebaseUser.name : undefined,
          sessionId: savedSessionId ?? undefined,
          title: cleanMessage,
          mode: modeDef.id,
          model: responseModel,
          userMessage: cleanMessage,
          assistantMessage: text,
          sourcesJson: JSON.stringify({ webSources, mapsSources }),
        });
      } catch (dbErr) {
        console.error('Non-fatal Cloud SQL chat save error:', dbErr);
      }
    }

    res.json({
      text,
      model: responseModel,
      mode: modeDef.id,
      webSources,
      mapsSources,
      sessionId: savedSessionId,
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

// Dedicated Google Search Grounding endpoint for live movie/event buzz & reviews
aiRoutes.post('/search-grounding', async (req, res) => {
  try {
    const { query, title, kind, city } = req.body ?? {};
    const prompt =
      String(query ?? '').trim() ||
      `Provide a crisp, helpful overview of latest audience reception, box office or tour highlights, and key info for "${String(title ?? 'cinema')}" (${String(kind ?? 'movie')}) in ${String(city ?? 'India')}. Keep it concise with bullet points.`;

    const ai = getGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        tools: [{ googleSearch: {} }],
      },
    });

    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
    const webSources = extractWebSources(chunks);

    res.json({
      text: response.text ?? '',
      model: 'gemini-4-hydrogen',
      webSources,
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

// Dedicated Google Maps Grounding endpoint for cinema dining, transit, and parking
aiRoutes.post('/maps-grounding', async (req, res) => {
  try {
    const { query, venueName, city, latLng } = req.body ?? {};
    const prompt =
      String(query ?? '').trim() ||
      `Suggest top nearby restaurants, coffee spots, parking, and metro/transit access around ${String(venueName ?? 'cinema multiplex')} in ${String(city ?? 'Hyderabad')}.`;

    const ai = getGeminiClient();
    const config: Record<string, unknown> = {
      tools: [{ googleMaps: {} }],
    };

    if (
      latLng &&
      typeof latLng.latitude === 'number' &&
      typeof latLng.longitude === 'number'
    ) {
      config.toolConfig = {
        retrievalConfig: {
          latLng: {
            latitude: latLng.latitude,
            longitude: latLng.longitude,
          },
        },
      };
    }

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config,
    });

    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
    const mapsSources = extractMapsSources(chunks);

    res.json({
      text: response.text ?? '',
      model: 'gemini-4-hydrogen',
      mapsSources,
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

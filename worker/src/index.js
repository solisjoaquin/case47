/**
 * CASO 47 — Cloudflare Worker
 * 
 * Rutas:
 *   POST /chat/:witnessId     → Envía mensaje, recibe respuesta de texto
 *   POST /voice/:witnessId    → Genera audio con ElevenLabs para el último mensaje
 *   DELETE /reset/:witnessId  → Resetea la memoria del testigo
 *   GET  /status/:witnessId   → Devuelve estado actual (trust, mensajes, etc.)
 */

export { WitnessDurableObject } from './witness.js';
export { CaseDurableObject } from './case.js';

const WITNESS_IDS = ['elena', 'marcos', 'diana', 'rex'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathParts = url.pathname.split('/').filter(Boolean);
    const route = pathParts[0];
    const id = pathParts[1];

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // ─── Ruta: Nueva Partida ──────────────────────────────────────────────
      if (route === 'new-game' && request.method === 'POST') {
        // 1. Generar caso con Gemini
        const caseData = await generateNewCase(env.GEMINI_API_KEY);
        
        // 2. Persistir en CaseDO
        const caseDoId = env.CASE_DO.idFromName('current-case');
        const caseStub = env.CASE_DO.get(caseDoId);
        await caseStub.fetch(new Request('http://do/set-case', {
          method: 'POST',
          body: JSON.stringify(caseData)
        }));

        // 3. Resetear todos los testigos
        for (const witnessId of WITNESS_IDS) {
          const doId = env.WITNESS_DO.idFromName(witnessId);
          const witnessStub = env.WITNESS_DO.get(doId);
          await witnessStub.fetch(new Request('http://do/reset', { method: 'DELETE' }));
        }

        return json({ ok: true, case: caseData }, 200, corsHeaders);
      }

      // ─── Ruta: Acusación ──────────────────────────────────────────────────
      if (route === 'accuse' && request.method === 'POST') {
        const caseDoId = env.CASE_DO.idFromName('current-case');
        const caseStub = env.CASE_DO.get(caseDoId);
        const result = await caseStub.fetch(new Request('http://do/verify-accusation', {
          method: 'POST',
          body: request.body
        }));
        const data = await result.json();
        return json(data, 200, corsHeaders);
      }

      // ─── Rutas de Testigos (chat, status, reset, voice) ────────────────────
      if (!id) {
        return json({ error: 'ID requerido' }, 400, corsHeaders);
      }

      const doId = env.WITNESS_DO.idFromName(id);
      const witnessStub = env.WITNESS_DO.get(doId);

      const doUrl = new URL(request.url);
      doUrl.pathname = `/${route}`;

      const doRequest = new Request(doUrl.toString(), {
        method: request.method,
        headers: request.headers,
        body: request.body,
      });

      const doResponse = await witnessStub.fetch(doRequest, { env });
      const data = await doResponse.json();

      if (route === 'chat' && data.text && env.ELEVENLABS_API_KEY) {
        const audioBase64 = await generateVoice(
          data.text,
          data.voiceId,
          data.emotion,
          env.ELEVENLABS_API_KEY
        );
        data.audioBase64 = audioBase64;
      }

      return json(data, doResponse.status, corsHeaders);

    } catch (err) {
      console.error('Worker error:', err);
      return json({ error: err.message }, 500, corsHeaders);
    }
  }
};

async function generateNewCase(apiKey) {
  const model = 'gemini-flash-lite-latest';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const prompt = `Genera un caso de asesinato coherente para un juego de detectives tipo Clue.
Hay 4 sospechosos: elena (gerente del hotel), marcos (chef), diana (pianista), rex (portero nocturno).
La víctima es Victor Crane, un hombre de negocios adinerado.

Debes devolver exclusivamente un JSON con esta estructura:
{
  "culprit": "id_del_culpable",
  "motive": "descripción del motivo",
  "method": "cómo lo mató",
  "alibi": "la coartada falsa que dice el culpable",
  "cluesPerWitness": {
    "elena": "lo que ella sabe o vio (pista fragmentada)",
    "marcos": "lo que él sabe o vio",
    "diana": "lo que ella sabe o vio",
    "rex": "lo que él sabe o vio"
  }
}

Importante:
- El culpable debe ser uno de los 4 IDs: elena, marcos, diana, rex.
- Cada testigo tiene una parte de la verdad. 
- El culpable miente en su coartada pero puede dar pistas verdaderas sobre otros.
- El tono debe ser de cine negro, misterioso.
- Idioma: Español.`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        response_mime_type: "application/json",
      }
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Gemini Error (Case Gen): ${err}`);
  }

  const data = await response.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  return JSON.parse(text);
}

// ─── ElevenLabs TTS ────────────────────────────────────────────────────────

const EMOTION_VOICE_SETTINGS = {
  NERVIOSA:    { stability: 0.3, similarity_boost: 0.7, style: 0.6 },
  DEFENSIVA:   { stability: 0.4, similarity_boost: 0.8, style: 0.5 },
  EVASIVA:     { stability: 0.5, similarity_boost: 0.7, style: 0.3 },
  AGRESIVA:    { stability: 0.2, similarity_boost: 0.9, style: 0.8 },
  CONFUNDIDA:  { stability: 0.3, similarity_boost: 0.6, style: 0.4 },
  ASUSTADA:    { stability: 0.2, similarity_boost: 0.8, style: 0.7 },
  TRANQUILA:   { stability: 0.8, similarity_boost: 0.7, style: 0.2 },
  CÍNICA:      { stability: 0.6, similarity_boost: 0.8, style: 0.5 },
  DEFAULT:     { stability: 0.5, similarity_boost: 0.75, style: 0.4 },
};

async function generateVoice(text, voiceId, emotion, apiKey) {
  const settings = EMOTION_VOICE_SETTINGS[emotion?.toUpperCase()] 
    ?? EMOTION_VOICE_SETTINGS.DEFAULT;

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        model_id: 'eleven_multilingual_v2',  // Soporta español
        voice_settings: settings,
      }),
    }
  );

  if (!response.ok) {
    const err = await response.text();
    console.error('ElevenLabs error:', err);
    return null;  // Audio falla silenciosamente, el texto igual se devuelve
  }

  // Convierte el audio binario a base64 para enviarlo como JSON
  const audioBuffer = await response.arrayBuffer();
  return arrayBufferToBase64(audioBuffer);
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function arrayBufferToBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

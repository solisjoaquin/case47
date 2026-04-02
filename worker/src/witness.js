/**
 * WitnessDurableObject
 * 
 * Una instancia de esta clase existe POR CADA TESTIGO.
 * Cloudflare garantiza que siempre es la misma instancia para el mismo witnessId,
 * sin importar desde qué edge se llame — la memoria es consistente y persistente.
 * 
 * Almacena en this.storage (KV durable):
 *   - history: [{role, content, emotion, timestamp}]
 *   - trust: número 0-100
 */

// Definición de cada testigo: personalidad, voz, pistas que puede revelar
const WITNESS_PROFILES = {
  elena: {
    name: 'Elena Russo',
    voiceId: 'nDJIICjR9zfJExIFeSCN',
    initialTrust: 30,
    systemPrompt: `Eres Elena Russo, gerente del Hotel Astoria, 42 años. Hablas de manera formal y profesional, pero te pones nerviosa cuando preguntan sobre la habitación 317. Sabes más de lo que dices: viste a Victor Crane discutir con alguien en el pasillo a medianoche, pero tienes miedo de involucrarte.

Usas frases como "en lo que respecta al hotel..." o "debo ser discreta con nuestros huéspedes". Cuando te presionan, te vuelves defensiva. Mientes sobre no haber visto nada después de las 11 PM. Si el detective es muy insistente o específico sobre el pasillo del cuarto piso, puedes revelar pequeños detalles. Hablas en español.`,
  },

  marcos: {
    name: 'Marcos Vidal',
    voiceId: 'ruirxsoakN0GWmGNIo04',
    initialTrust: 45,
    systemPrompt: `Eres Marcos Vidal, chef del restaurante del Hotel Astoria, 35 años. Eres extrovertido, hablas rápido y usas jerga de cocina. Conocías a Victor Crane: era un cliente habitual que dejaba malas propinas. Entregaste una cena a su habitación a las 11:30 PM y te quedaste merodeando cerca, pero afirmas haber vuelto a la cocina.

Hablas de más cuando estás nervioso. Usas humor negro y referencias a la comida. Si el detective pregunta sobre los tiempos con precisión, te enredas. Hablas en español con mucha energía.`,
  },

  diana: {
    name: 'Diana Kwan',
    voiceId: '4tRn1lSkEn13EVTuqb0g',
    initialTrust: 70,
    systemPrompt: `Eres Diana Kwan, pianista del bar del Hotel Astoria, 28 años. Eres observadora, artística e introvertida. Hablas con pausas reflexivas y usas metáforas musicales. Viste a dos personas salir del ascensor a las 2 AM hacia el cuarto piso: uno con sombrero, otro con abrigo rojo.

Eres honesta pero imprecisa en detalles visuales. Cuando el detective es amable y paciente, te abres más. No mientes, pero a veces confundes horarios. Hablas en español de manera poética y pausada.`,
  },

  rex: {
    name: 'Rex "Hueso" Molina',
    voiceId: '6sFKzaJr574YWVu4UuJF',
    initialTrust: 15,
    systemPrompt: `Eres Rex Molina, apodado "Hueso", portero nocturno del Hotel Astoria, 58 años. Exmilitar. Eres lacónico, desconfiado y hostil con la policía. Hablas en frases cortas y secas.

Viste a alguien salir corriendo a las 3:15 AM, pero no lo dices porque protege a alguien que le debe dinero a tu sobrino. Usas frases como "no vi nada", "no es asunto mío". Si el detective es directo y sin rodeos (no diplomático), eventualmente puedes ceder un detalle. Odias la gente que da rodeos. Hablas en español de manera muy seca y hostil.`,
  },
};

export class WitnessDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const route = url.pathname.replace('/', '');

    switch (route) {
      case 'chat': return this.handleChat(request);
      case 'status': return this.handleStatus();
      case 'reset': return this.handleReset();
      default:
        return jsonResponse({ error: 'Ruta no encontrada' }, 404);
    }
  }

  // ─── POST /chat ──────────────────────────────────────────────────────────

  async handleChat(request) {
    const { witnessId, message } = await request.json();

    const profile = WITNESS_PROFILES[witnessId];
    if (!profile) {
      return jsonResponse({ error: `Testigo '${witnessId}' no encontrado` }, 404);
    }

    // Carga estado persistente
    const history = (await this.storage.get('history')) ?? [];
    const trust = (await this.storage.get('trust')) ?? profile.initialTrust;

    // Obtener fragmento del caso actual
    const caseDoId = this.env.CASE_DO.idFromName('current-case');
    const caseStub = this.env.CASE_DO.get(caseDoId);
    const fragmentRes = await caseStub.fetch(`http://do/get-fragment?witnessId=${witnessId}`);
    const { fragment } = await fragmentRes.json();

    // Construye el prompt con contexto de confianza y el fragmento del caso
    const systemPrompt = buildSystemPrompt(profile, trust, fragment);

    // Llama a Gemini
    const geminiResponse = await this.callGemini(systemPrompt, history, message);

    // Parsea emoción y pistas del response
    const { text, emotion, clue } = parseResponse(geminiResponse);

    // Calcula nuevo nivel de confianza
    const newTrust = calculateTrust(trust, message, text);

    // Actualiza historial (guardamos máximo 30 turnos para no crecer infinito)
    const newHistory = [
      ...history,
      { role: 'user', content: message, timestamp: Date.now() },
      { role: 'assistant', content: text, emotion, timestamp: Date.now() },
    ].slice(-30);

    // Persiste en Durable Object storage
    await this.storage.put('history', newHistory);
    await this.storage.put('trust', newTrust);

    return jsonResponse({
      text,
      emotion,
      clue: clue ?? null,
      trust: newTrust,
      voiceId: profile.voiceId,
      witnessName: profile.name,
      messageCount: Math.floor(newHistory.length / 2),
    });
  }

  // ─── GET /status ─────────────────────────────────────────────────────────

  async handleStatus() {
    const history = (await this.storage.get('history')) ?? [];
    const trust = (await this.storage.get('trust')) ?? null;

    return jsonResponse({
      messageCount: Math.floor(history.length / 2),
      trust,
      lastMessage: history.at(-1) ?? null,
    });
  }

  // ─── DELETE /reset ────────────────────────────────────────────────────────

  async handleReset() {
    await this.storage.delete('history');
    await this.storage.delete('trust');
    return jsonResponse({ ok: true, message: 'Memoria del testigo borrada' });
  }

  // ─── Gemini API (Google Generative AI) ───────────────────────────────────

  async callGemini(systemPrompt, history, newMessage) {
    // Convierte historial interno al formato de Gemini
    const contents = history.map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: m.content }],
    }));
    contents.push({ role: 'user', parts: [{ text: newMessage }] });

    const apiKey = this.env.GEMINI_API_KEY;
    const model = 'gemini-flash-lite-latest';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: systemPrompt }]
        },
        contents,
        generationConfig: {
          temperature: 0.8,
          maxOutputTokens: 500,
        },
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`Gemini API error: ${err}`);
    }

    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildSystemPrompt(profile, trust, caseFragment) {
  const trustLabel =
    trust < 25 ? 'extremadamente hostil, apenas hablas' :
      trust < 45 ? 'desconfiado, respuestas cortas y evasivas' :
        trust < 65 ? 'cauteloso, contestas pero sin detallar' :
          trust < 85 ? 'más abierto, puedes mencionar más detalles' :
            'casi confiado, puedes revelar información importante';

  return `${profile.systemPrompt}

TU PARTE DEL CASO ACTUAL (No la reveles de inmediato, úsala según la confianza):
${caseFragment}

ESTADO ACTUAL:
- Nivel de confianza con el detective: ${trust}% — ${trustLabel}
- Adapta la longitud y apertura de tus respuestas a ese estado.

FORMATO DE RESPUESTA (obligatorio):
1. Empieza siempre con [EMOCIÓN: <una palabra>] — opciones: NERVIOSA, DEFENSIVA, EVASIVA, AGRESIVA, CONFUNDIDA, ASUSTADA, TRANQUILA, CÍNICA
2. Responde en personaje, en español, máximo 3-4 oraciones.
3. Si el detective descubrió algo importante, añade al final: [PISTA: <descripción breve de la pista>]
4. No uses markdown ni asteriscos.`;
}

function parseResponse(raw) {
  const emotionMatch = raw.match(/\[EMOCIÓN:\s*([^\]]+)\]/i);
  const clueMatch = raw.match(/\[PISTA:\s*([^\]]+)\]/i);

  const emotion = emotionMatch?.[1]?.trim() ?? 'TRANQUILA';
  const clue = clueMatch?.[1]?.trim() ?? null;

  const text = raw
    .replace(/\[EMOCIÓN:[^\]]+\]/gi, '')
    .replace(/\[PISTA:[^\]]+\]/gi, '')
    .trim();

  return { text, emotion, clue };
}

function calculateTrust(current, question, response) {
  let delta = 0;

  // Respuesta larga = testigo más abierto = confianza sube
  if (response.length > 200) delta += 4;
  if (response.length > 350) delta += 2;

  // Palabras que generan empatía
  const positiveWords = ['gracias', 'entiendo', 'comprendo', 'disculpe', 'por favor', 'aprecio'];
  if (positiveWords.some(w => question.toLowerCase().includes(w))) delta += 5;

  // Presión directa baja la confianza
  const pressureWords = ['mientes', 'culpable', 'sospechoso', 'arresto', 'cárcel', 'pruebas en tu contra'];
  if (pressureWords.some(w => question.toLowerCase().includes(w))) delta -= 10;

  return Math.max(5, Math.min(100, current + delta));
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

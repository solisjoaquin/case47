/**
 * CaseDurableObject
 * 
 * Este Durable Object es el "cerebro" de la partida.
 * Solo existe una instancia ('current-case') que guarda el expediente generado por la IA.
 */

export class CaseDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const route = url.pathname.slice(1); // Elimina el leading slash

    switch (route) {
      case 'set-case':
        return this.handleSetCase(request);
      case 'get-fragment':
        return this.handleGetFragment(request);
      case 'verify-accusation':
        return this.handleVerifyAccusation(request);
      case 'get-full-case':
        return this.handleGetFullCase();
      default:
        return new Response(JSON.stringify({ error: 'Ruta no encontrada en CaseDO' }), { status: 404 });
    }
  }

  // 1. Inicia una nueva partida con el expediente de la IA
  async handleSetCase(request) {
    const caseData = await request.json();
    
    // Guardamos todo el objeto en el storage
    await this.storage.put('case', caseData);
    await this.storage.put('revealed', false);
    
    return jsonResponse({ ok: true, message: 'Caso persistido correctamente' });
  }

  // 2. Devuelve la pista específica para un testigo
  async handleGetFragment(request) {
    const url = new URL(request.url);
    const witnessId = url.searchParams.get('witnessId');
    
    const caseData = await this.storage.get('case');
    if (!caseData) {
      return jsonResponse({ error: 'No hay un caso activo' }, 404);
    }

    const fragment = caseData.cluesPerWitness?.[witnessId] || "No tienes información relevante sobre este caso.";
    
    return jsonResponse({ fragment });
  }

  // 3. Verifica si la acusación es correcta
  async handleVerifyAccusation(request) {
    const { accusation } = await request.json();
    const caseData = await this.storage.get('case');

    if (!caseData) {
      return jsonResponse({ error: 'No hay un caso activo' }, 400);
    }

    const isCorrect = (accusation.toLowerCase() === caseData.culprit.toLowerCase());
    await this.storage.put('revealed', true);

    return jsonResponse({
      correct: isCorrect,
      culprit: caseData.culprit,
      explanation: {
        motive: caseData.motive,
        method: caseData.method,
        alibi: caseData.alibi
      },
      fullCase: caseData
    });
  }

  async handleGetFullCase() {
    const caseData = await this.storage.get('case');
    const revealed = await this.storage.get('revealed');
    return jsonResponse({ case: revealed ? caseData : null, revealed });
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

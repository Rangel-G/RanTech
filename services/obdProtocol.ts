// services/obdProtocol.ts
//
// Lógica pura do protocolo ELM327 (sem React Native / BLE / USB), para poder
// ser testada isolada: montagem de frames, classificação de respostas e
// extração de bytes de PID.
//
// Regra central (anti-dado-trocado): uma resposta só é aceita para o comando
// pendente se o prefixo dela corresponder ao comando enviado. Resposta
// atrasada de outro PID, eco do comando, "SEARCHING..." sem dado e banners
// são ignorados (o comando segue esperando até o timeout); erros definitivos
// do ELM ("NO DATA", "UNABLE TO CONNECT", "?", "STOPPED", "ERROR") rejeitam
// o comando na hora, sem nunca resolver com dado de outro PID.

export type ElmResponse =
    | { kind: 'data'; bytes: number[] }        // 41 <PID> <bytes...>
    | { kind: 'voltage'; volts: number }       // resposta do ATRV ("14.1V")
    | { kind: 'ok' }                           // "OK" ou banner do ATZ
    | { kind: 'error'; reason: string }        // erro definitivo do ELM
    | { kind: 'ignore'; reason: string };      // não é deste comando; esperar

const DEFINITIVE_ERRORS = [
    'NODATA',
    'UNABLETOCONNECT',
    'STOPPED',
    'BUSINITERROR',
    'CANERROR',
    'FBERROR',
    'DATAERROR',
    'BUFFERFULL',
    'ERROR',
];

/** Remove espaços, CR/LF e normaliza para maiúsculas: "41 0c 1a f8\r" -> "410C1AF8". */
export function compactResponse(raw: string): string {
    return raw.replace(/[\s\r\n]/g, '').toUpperCase();
}

/**
 * Acumula chunks (BLE fragmenta, USB também) e entrega frames completos,
 * delimitados pelo prompt '>' do ELM327. Se duas respostas chegarem
 * coalescidas num chunk só, as duas são entregues, na ordem.
 */
export class ElmFrameAssembler {
    private buffer = '';

    push(chunk: string): string[] {
        this.buffer += chunk;
        const frames: string[] = [];
        let promptIndex = this.buffer.indexOf('>');
        while (promptIndex !== -1) {
            frames.push(this.buffer.slice(0, promptIndex));
            this.buffer = this.buffer.slice(promptIndex + 1);
            promptIndex = this.buffer.indexOf('>');
        }
        return frames;
    }

    /** Descarta resíduo parcial (resposta atrasada) antes de um novo comando. */
    clear(): void {
        this.buffer = '';
    }
}

/**
 * Extrai os bytes de dados de uma resposta de PID modo 01, validando o
 * prefixo "41<PID>". Aceita com ou sem espaços (ATS0 ligado ou não) e
 * tolera prefixos textuais como "SEARCHING..." antes do dado.
 * Retorna null se a resposta não for deste PID.
 */
export function extractPidBytes(pidCommand: string, raw: string): number[] | null {
    const pid = pidCommand.toUpperCase();
    if (!/^01[0-9A-F]{2}$/.test(pid)) return null;

    const compact = compactResponse(raw);
    const prefix = `41${pid.slice(2)}`;
    const start = compact.indexOf(prefix);
    if (start === -1) return null;

    const hex = compact.slice(start + prefix.length);
    if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9A-F]+$/.test(hex)) {
        return null;
    }

    const bytes: number[] = [];
    for (let i = 0; i < hex.length; i += 2) {
        bytes.push(parseInt(hex.slice(i, i + 2), 16));
    }
    return bytes;
}

/**
 * Classifica um frame recebido em relação ao comando pendente.
 * Nunca aceita dado de outro PID para o comando atual.
 */
export function classifyResponse(command: string, rawFrame: string): ElmResponse {
    const cmd = command.toUpperCase();
    const compact = compactResponse(rawFrame);

    if (compact.length === 0) {
        return { kind: 'ignore', reason: 'frame vazio' };
    }

    // Eco do próprio comando (ATE0 ainda não pegou): não é resposta.
    if (compact === cmd) {
        return { kind: 'ignore', reason: `eco de ${cmd}` };
    }

    // Comando de PID modo 01: só aceita prefixo 41<PID> correspondente.
    // "SEARCHING...410C..." é aceito porque o dado válido vem depois.
    if (/^01[0-9A-F]{2}$/.test(cmd)) {
        const bytes = extractPidBytes(cmd, rawFrame);
        if (bytes !== null) return { kind: 'data', bytes };

        const definitive = DEFINITIVE_ERRORS.find((token) => compact.includes(token));
        if (definitive) return { kind: 'error', reason: definitive };
        if (compact === '?') return { kind: 'error', reason: 'comando não reconhecido (?)' };
        if (compact.includes('SEARCHING')) {
            return { kind: 'ignore', reason: 'SEARCHING sem dado ainda' };
        }
        return { kind: 'ignore', reason: `resposta não é do PID ${cmd}: "${rawFrame.trim()}"` };
    }

    // ATRV: tensão no formato "14.1V" (pode vir com eco na frente se ATE0 falhou).
    if (cmd === 'ATRV') {
        const match = compact.match(/(\d+(?:\.\d+)?)V/);
        if (match) return { kind: 'voltage', volts: parseFloat(match[1]) };
        const definitive = DEFINITIVE_ERRORS.find((token) => compact.includes(token));
        if (definitive) return { kind: 'error', reason: definitive };
        return { kind: 'ignore', reason: `resposta não é tensão: "${rawFrame.trim()}"` };
    }

    // Comandos AT de configuração: "OK"; ATZ responde o banner "ELM327...".
    if (cmd.startsWith('AT')) {
        if (compact.includes('OK') || compact.includes('ELM327')) return { kind: 'ok' };
        if (compact === '?') return { kind: 'error', reason: `${cmd} não reconhecido (?)` };
        const definitive = DEFINITIVE_ERRORS.find((token) => compact.includes(token));
        if (definitive) return { kind: 'error', reason: definitive };
        return { kind: 'ignore', reason: `resposta inesperada para ${cmd}: "${rawFrame.trim()}"` };
    }

    return { kind: 'ignore', reason: `comando desconhecido ${cmd}` };
}

/**
 * Interpreta o bitmask de PIDs suportados (respostas de 0100/0120/0140).
 * `rangeStart` é o PID base da faixa (0x00, 0x20, 0x40). Retorna o conjunto
 * de códigos de PID suportados nessa faixa; o bit do próximo range
 * (0x20/0x40/...) vem incluído quando presente.
 */
export function parseSupportedPids(rangeStart: number, bytes: number[]): Set<number> {
    const supported = new Set<number>();
    for (let byteIndex = 0; byteIndex < 4 && byteIndex < bytes.length; byteIndex++) {
        for (let bit = 0; bit < 8; bit++) {
            if (bytes[byteIndex] & (0x80 >> bit)) {
                supported.add(rangeStart + byteIndex * 8 + bit + 1);
            }
        }
    }
    return supported;
}

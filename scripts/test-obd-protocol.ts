// scripts/test-obd-protocol.ts
// Testes da lógica pura OBD (services/obdProtocol.ts), sem framework.
// Rodar: npx tsc services/obdProtocol.ts scripts/test-obd-protocol.ts \
//          --module commonjs --target es2022 --outDir /tmp/obd-test
//        node /tmp/obd-test/scripts/test-obd-protocol.js
import {
    classifyResponse,
    ElmFrameAssembler,
    extractPidBytes,
    parseSupportedPids,
} from '../services/obdProtocol';

let failures = 0;

function check(name: string, condition: boolean, detail?: string) {
    if (condition) {
        console.log(`ok   ${name}`);
    } else {
        failures++;
        console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    }
}

// 1. Resposta correta, com e sem espaços (ATS0)
const rpmSpaced = classifyResponse('010C', '41 0C 1A F8');
check('RPM com espaços', rpmSpaced.kind === 'data' && rpmSpaced.bytes[0] === 0x1a && rpmSpaced.bytes[1] === 0xf8);
const rpmCompact = classifyResponse('010C', '410C1AF8');
check('RPM sem espaços (ATS0)', rpmCompact.kind === 'data' && rpmCompact.bytes.length === 2);

// 2. Resposta atrasada de outro PID não resolve o comando atual
const late = classifyResponse('010D', '41 0C 1A F8');
check('atrasada de outro PID é ignorada', late.kind === 'ignore', JSON.stringify(late));
check('extractPidBytes rejeita outro PID', extractPidBytes('010D', '41 0C 1A F8') === null);

// 3. Eco ligado não é resposta; eco + dado no mesmo frame é aceito pelo prefixo
check('eco puro ignorado', classifyResponse('010C', '010C').kind === 'ignore');
const echoPlusData = classifyResponse('010C', '010C\r41 0C 1A F8');
check('eco + dado aceito', echoPlusData.kind === 'data');

// 4. SEARCHING: sozinho espera; com dado depois, aceita
check('SEARCHING sozinho espera', classifyResponse('0100', 'SEARCHING...').kind === 'ignore');
const searchingData = classifyResponse('0100', 'SEARCHING...\r41 00 18 38 80 00');
check('SEARCHING + dado aceito', searchingData.kind === 'data' && searchingData.bytes.length === 4);

// 5. Erros definitivos rejeitam (não resolvem com dado)
check('NO DATA é erro', classifyResponse('010B', 'NO DATA').kind === 'error');
check('UNABLE TO CONNECT é erro', classifyResponse('010C', 'UNABLE TO CONNECT').kind === 'error');
check('? é erro', classifyResponse('010C', '?').kind === 'error');
check('STOPPED é erro', classifyResponse('010C', 'STOPPED').kind === 'error');

// 6. ATRV
const volts = classifyResponse('ATRV', '14.1V');
check('ATRV tensão', volts.kind === 'voltage' && volts.volts === 14.1);
check('ATRV eco ignorado', classifyResponse('ATRV', 'ATRV').kind === 'ignore');
check('resposta de PID não vira tensão', classifyResponse('ATRV', '41 0C 1A F8').kind === 'ignore');

// 7. Comandos AT
check('AT OK', classifyResponse('ATE0', 'OK').kind === 'ok');
check('ATZ banner', classifyResponse('ATZ', '\r\rELM327 v1.5').kind === 'ok');
check('AT ? é erro', classifyResponse('ATSP6', '?').kind === 'error');

// 8. Chunk fragmentado (BLE) só entrega no '>'
const assembler = new ElmFrameAssembler();
check('fragmento 1 sem frame', assembler.push('41 0C 1').length === 0);
check('fragmento 2 sem frame', assembler.push('A F').length === 0);
const completed = assembler.push('8\r>');
check('frame completo no >', completed.length === 1 && completed[0].includes('41 0C 1A F8'));

// 9. Duas respostas coalescidas: ambas entregues, na ordem; a atrasada é
// ignorada e a certa resolve (simula o laço do handleIncomingChunk)
const coalesced = new ElmFrameAssembler().push('41 0C 1A F8\r>41 0D 3C\r>');
check('coalescidas entregues', coalesced.length === 2);
const classified = coalesced.map((frame) => classifyResponse('010D', frame));
check('coalescidas: 1ª ignorada, 2ª aceita',
    classified[0].kind === 'ignore' && classified[1].kind === 'data');

// 10. clear() descarta resíduo parcial
const clearing = new ElmFrameAssembler();
clearing.push('41 0C 1A');
clearing.clear();
check('clear descarta resíduo', clearing.push(' F8>').length === 1 &&
    classifyResponse('010D', ' F8').kind === 'ignore');

// 11. Bitmask de PIDs suportados
const supported = parseSupportedPids(0x00, [0x18, 0x38, 0x80, 0x00]);
check('bitmask 0100', [0x04, 0x05, 0x0b, 0x0c, 0x0d, 0x11].every((pid) => supported.has(pid))
    && !supported.has(0x0a) && !supported.has(0x20));
const withNext = parseSupportedPids(0x00, [0x00, 0x00, 0x00, 0x01]);
check('bitmask indica faixa 0120', withNext.has(0x20));

if (failures > 0) {
    console.error(`\n${failures} teste(s) falharam`);
    process.exit(1);
}
console.log('\nTodos os testes passaram');

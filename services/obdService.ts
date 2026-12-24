import { OBD_PIDS, ObdPid } from "../constants/obdPids";
import BleManager, { bleEmitter, ensureBleManagerStarted } from "./ble/ble-manager";
import { requestBlePermissions } from "./ble/ble-permissions";
import {
    classifyResponse,
    ElmFrameAssembler,
    ElmResponse,
    parseSupportedPids,
} from "./obdProtocol";
import { UsbService } from "./UsbService";

const OBD_SERVICE_UUID = '0000ffe0-0000-1000-8000-00805f9b34fb';
const OBD_CHARACTERISTIC_UUID = '0000ffe1-0000-1000-8000-00805f9b34fb';

const SIMULATION_MODE = false;

export interface OBDDevice {
    id: string;
    name?: string;
}

export type OBDDataCallback = (pidKey: string, value: number) => void;
export type OBDDisconnectedCallback = (reason: string) => void;

interface PendingCommand {
    command: string;
    resolve: (response: ElmResponse) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

class OBDService {
    private connectedDeviceId: string | null = null;
    private activeConnection: 'bluetooth' | 'usb' | null = null; // <-- Nova flag para gerenciar o tipo de cabo/sinal
    private scanListener: ReturnType<typeof bleEmitter.addListener> | null = null;
    private notifyListener: ReturnType<typeof bleEmitter.addListener> | null = null;
    private disconnectListener: ReturnType<typeof bleEmitter.addListener> | null = null;
    private onDisconnected: OBDDisconnectedCallback | null = null;

    private isPolling = false;
    private readonly frameAssembler = new ElmFrameAssembler();
    private pending: PendingCommand | null = null;
    // PIDs suportados detectados via 0100/0120/0140; null = não detectado (consulta tudo).
    private supportedPids: Set<number> | null = null;

    /** Registra quem deve ser avisado quando a conexão cai sozinha (BLE). */
    setOnDisconnected(callback: OBDDisconnectedCallback | null) {
        this.onDisconnected = callback;
    }

    async startScan(
        onDeviceFound: (device: OBDDevice) => void,
        onError?: (error: Error) => void
    ): Promise<void> {
        if (SIMULATION_MODE) {
            setTimeout(() => {
                onDeviceFound({ id: 'SIM-001', name: 'OBDII_Simulador' });
            }, 1000);
            return;
        }

        try {
            const hasPermission = await requestBlePermissions();
            if (!hasPermission) {
                onError?.(new Error('Permissões de Bluetooth negadas.'));
                return;
            }

            await ensureBleManagerStarted();

            this.scanListener?.remove();
            this.scanListener = bleEmitter.addListener('BleManagerDiscoverPeripheral', (peripheral) => {
                if (peripheral.name) {
                    onDeviceFound({ id: peripheral.id, name: peripheral.name });
                }
            });

            await BleManager.scan({
                serviceUUIDs: [],
                seconds: 10,
                allowDuplicates: true,
            });
        } catch (error) {
            console.error('Erro ao iniciar scan OBD:', error);
            onError?.(error instanceof Error ? error : new Error('Falha ao iniciar scan Bluetooth.'));
        }
    }

    stopScan() {
        if (!SIMULATION_MODE) {
            this.scanListener?.remove();
            this.scanListener = null;
            BleManager.stopScan();
        }
    }

    // <-- ATUALIZADO: Aceita o connectionType e direciona para BLE ou USB
    async connectToDevice(deviceId: string, connectionType: 'bluetooth' | 'usb' = 'bluetooth'): Promise<OBDDevice> {
        if (SIMULATION_MODE) {
            await new Promise(resolve => setTimeout(resolve, 500));
            this.connectedDeviceId = deviceId;
            this.activeConnection = connectionType;
            return { id: deviceId, name: 'OBDII_Simulador' };
        }

        try {
            this.activeConnection = connectionType;
            this.stopScan();

            if (connectionType === 'usb') {
                // FLUXO USB
                const usbConnected = await UsbService.connect(38400); // Baud Rate padrão (pode ser 115200 também)
                if (!usbConnected) throw new Error('Não foi possível abrir a porta USB serial.');

                this.connectedDeviceId = 'USB_HOST';

                // Redireciona a leitura contínua do USB para o nosso interpretador
                UsbService.startReading((chunk) => {
                    this.handleIncomingChunk(chunk);
                });

                await this.initializeELM327();
                return { id: 'USB_HOST', name: 'OBDII USB (Serial)' };

            } else {
                // FLUXO BLUETOOTH ORIGINAL
                await ensureBleManagerStarted();
                await BleManager.connect(deviceId);
                await BleManager.retrieveServices(deviceId);
                this.connectedDeviceId = deviceId;

                this.setupNotificationListener();
                this.setupDisconnectListener();
                await this.initializeELM327();
                return { id: deviceId, name: 'OBDII Device (BLE)' };
            }

        } catch (error) {
            // Init falhou (adaptador mudo, ECU sem resposta etc.): não fica
            // CONNECTED cego — limpa tudo e propaga o motivo para a tela.
            this.stopPolling();
            if (connectionType === 'usb') {
                await UsbService.disconnect().catch(() => { });
            }
            this.disconnectListener?.remove();
            this.disconnectListener = null;
            this.notifyListener?.remove();
            this.notifyListener = null;
            this.supportedPids = null;
            this.connectedDeviceId = null;
            this.activeConnection = null;
            throw error;
        }
    }

    /**
     * Init sincronizado: espera a resposta de cada comando AT. Se o
     * adaptador não responder, lança erro (a tela mostra ERROR com o
     * motivo) em vez de fingir CONNECTED.
     *
     * Protocolo: tenta ATSP6 (ISO 15765-4 CAN 11-bit/500k, o do Ka) com
     * uma consulta de prova; se a ECU não responder, cai para ATSP0
     * (busca automática) e prova de novo — assim não quebra em outro carro.
     * A prova é o 0100, que já serve para detectar os PIDs suportados.
     */
    private async initializeELM327() {
        await this.sendCommand('ATZ', 3000);   // reset; responde o banner ELM327
        await this.sendCommand('ATE0', 2000);  // desativa eco
        await this.sendCommand('ATL0', 2000);  // desativa linefeeds
        await this.sendCommand('ATH0', 2000);  // desativa cabeçalhos
        await this.sendCommand('ATS0', 2000);  // desativa espaços (parser aceita os dois)
        await this.sendCommand('ATAT1', 2000); // timing adaptativo do ELM

        try {
            await this.sendCommand('ATSP6', 2000);
            this.supportedPids = await this.detectSupportedPids();
        } catch (error) {
            console.warn('[OBD] ATSP6 sem resposta da ECU, tentando busca automática (ATSP0):', error);
            await this.sendCommand('ATSP0', 2000);
            try {
                // Timeout maior: a busca de protocolo responde SEARCHING antes do dado.
                this.supportedPids = await this.detectSupportedPids(3000);
            } catch {
                throw new Error('Adaptador respondeu, mas a ECU não. Confira ignição ligada e o adaptador na porta OBD-II.');
            }
        }
    }

    /** Consulta 0100 (e 0120/0140 se a faixa seguinte existir). */
    private async detectSupportedPids(firstTimeoutMs = 3000): Promise<Set<number>> {
        const supported = new Set<number>();
        let rangeStart = 0x00;
        let timeoutMs = firstTimeoutMs;

        while (rangeStart <= 0x40) {
            const command = `01${rangeStart.toString(16).padStart(2, '0').toUpperCase()}`;
            const response = await this.sendCommand(command, timeoutMs);
            if (response.kind !== 'data') {
                throw new Error(`Resposta inesperada para ${command}`);
            }
            const rangePids = parseSupportedPids(rangeStart, response.bytes);
            rangePids.forEach((pid) => supported.add(pid));

            if (!rangePids.has(rangeStart + 0x20)) break;
            rangeStart += 0x20;
            timeoutMs = 1000;
        }

        console.log(`[OBD] PIDs suportados detectados: ${supported.size}`);
        return supported;
    }

    private isPidSupported(pidCommand: string): boolean {
        if (this.supportedPids === null) return true;
        const code = parseInt(pidCommand.slice(2), 16);
        return this.supportedPids.has(code);
    }

    /**
     * Inicia o ciclo contínuo de consulta dos PIDs OBD2
     */
    async startPolling(onDataReceived: OBDDataCallback) {
        if (this.isPolling) return;
        this.isPolling = true;

        const pidsToQuery: { key: string; pidObj: ObdPid }[] = [
            { key: 'RPM', pidObj: OBD_PIDS.RPM },
            { key: 'SPEED', pidObj: OBD_PIDS.SPEED },
            { key: 'COOLANT_TEMP', pidObj: OBD_PIDS.COOLANT_TEMP },
            { key: 'THROTTLE_POS', pidObj: OBD_PIDS.THROTTLE_POS },
            { key: 'ENGINE_LOAD', pidObj: OBD_PIDS.ENGINE_LOAD },
            { key: 'MAP', pidObj: OBD_PIDS.MAP },
        ].filter((item) => this.isPidSupported(item.pidObj.pid));

        // Tensão muda devagar: fora do round-robin, 1x a cada ~10 ciclos,
        // para não roubar cadência do RPM.
        const BATTERY_EVERY_CYCLES = 10;
        let cycle = 0;

        while (this.isPolling && (this.connectedDeviceId || SIMULATION_MODE)) {
            const items = cycle % BATTERY_EVERY_CYCLES === 0
                ? [...pidsToQuery, { key: 'BATTERY', pidObj: OBD_PIDS.BATTERY }]
                : pidsToQuery;

            for (const currentItem of items) {
                if (!this.isPolling) break;
                try {
                    const rawResponse = await this.queryPid(currentItem.pidObj.pid);
                    const parsedValue = currentItem.pidObj.parse(rawResponse);

                    if (parsedValue !== null && !isNaN(parsedValue)) {
                        onDataReceived(currentItem.key, parsedValue);
                    }
                } catch (error) {
                    if (this.isPolling) {
                        console.warn(`[OBD] Falha ao ler PID ${currentItem.key}:`, error);
                    }
                }
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            cycle++;
        }
    }

    stopPolling() {
        this.isPolling = false;
        this.rejectPending(new Error('Polling interrompido'));
        this.frameAssembler.clear();
    }

    private rejectPending(error: Error) {
        if (!this.pending) return;
        const pending = this.pending;
        this.pending = null;
        clearTimeout(pending.timer);
        pending.reject(error);
    }

    /**
     * Envia um comando e espera a resposta DELE. Frames de outro PID
     * (resposta atrasada), eco e SEARCHING sem dado são descartados e a
     * espera continua até o timeout — nunca resolve com dado trocado.
     * Erro definitivo do ELM (NO DATA, UNABLE TO CONNECT...) rejeita na hora.
     */
    private sendCommand(command: string, timeoutMs = 1000): Promise<ElmResponse> {
        return new Promise<ElmResponse>((resolve, reject) => {
            // Um comando por vez: o polling e o init já são sequenciais.
            this.rejectPending(new Error(`Comando ${this.pending?.command} substituído por ${command}`));
            // Descarta resíduo de resposta atrasada antes de enviar.
            this.frameAssembler.clear();

            const timer = setTimeout(() => {
                if (this.pending?.command === command) this.pending = null;
                reject(new Error(`Timeout no comando OBD: ${command}`));
            }, timeoutMs);

            this.pending = { command, resolve, reject, timer };

            this.writeCommand(`${command}\r`).catch((err: unknown) => {
                if (this.pending?.command === command) this.pending = null;
                clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            });
        });
    }

    /** Consulta um PID e devolve a resposta bruta já validada pelo prefixo. */
    private async queryPid(command: string): Promise<string> {
        const response = await this.sendCommand(command, 1000);
        if (response.kind === 'data') {
            const pid = command.slice(2).toUpperCase();
            const data = response.bytes
                .map((byte) => byte.toString(16).padStart(2, '0').toUpperCase())
                .join(' ');
            return `41 ${pid} ${data}`;
        }
        if (response.kind === 'voltage') {
            return `${response.volts}V`;
        }
        throw new Error(`Resposta inesperada para ${command}: ${response.kind}`);
    }

    private setupNotificationListener() {
        if (!this.connectedDeviceId || SIMULATION_MODE || this.activeConnection !== 'bluetooth') return;

        this.notifyListener?.remove();
        this.notifyListener = bleEmitter.addListener(
            'BleManagerDidUpdateValueForCharacteristic',
            ({ value, peripheral }) => {
                if (peripheral === this.connectedDeviceId && value) {
                    const chunk = String.fromCharCode(...value);
                    this.handleIncomingChunk(chunk);
                }
            }
        );

        BleManager.startNotification(
            this.connectedDeviceId,
            OBD_SERVICE_UUID,
            OBD_CHARACTERISTIC_UUID
        ).catch((err) => console.warn('[OBD] Erro ao ativar notificações BLE:', err));
    }

    private setupDisconnectListener() {
        if (!this.connectedDeviceId || SIMULATION_MODE || this.activeConnection !== 'bluetooth') return;

        this.disconnectListener?.remove();
        this.disconnectListener = bleEmitter.addListener(
            'BleManagerDisconnectPeripheral',
            (data: { peripheral: string }) => {
                if (data.peripheral !== this.connectedDeviceId) return;
                console.warn('[OBD] Conexão BLE perdida com o adaptador.');
                this.stopPolling();
                this.notifyListener?.remove();
                this.notifyListener = null;
                this.disconnectListener?.remove();
                this.disconnectListener = null;
                this.supportedPids = null;
                this.connectedDeviceId = null;
                this.activeConnection = null;
                this.onDisconnected?.('Conexão com o adaptador OBD-II perdida.');
            }
        );
    }

    private handleIncomingChunk(chunk: string) {
        // '>' delimita cada resposta; frames coalescidos são avaliados um a
        // um, na ordem — a segunda resposta nunca é engolida pela primeira.
        for (const frame of this.frameAssembler.push(chunk)) {
            if (!this.pending) {
                if (frame.trim().length > 0) {
                    console.warn(`[OBD] Frame sem comando pendente descartado: "${frame.trim()}"`);
                }
                continue;
            }

            const pending = this.pending;
            const classified = classifyResponse(pending.command, frame);

            if (classified.kind === 'ignore') {
                console.warn(`[OBD] Frame ignorado aguardando ${pending.command}: ${classified.reason}`);
                continue;
            }

            this.pending = null;
            clearTimeout(pending.timer);
            if (classified.kind === 'error') {
                pending.reject(new Error(`${pending.command}: ${classified.reason}`));
            } else {
                pending.resolve(classified);
            }
        }
    }

    // <-- ATUALIZADO: Roteamento Inteligente da escrita de dados
    async writeCommand(command: string) {
        if (SIMULATION_MODE) {
            setTimeout(() => this.generateMockResponse(command), 50);
            return;
        }

        if (!this.connectedDeviceId || !this.activeConnection) throw new Error('Nenhum dispositivo conectado');

        if (this.activeConnection === 'usb') {
            await UsbService.sendCommand(command);
        } else {
            const byteArray = command.split('').map(char => char.charCodeAt(0));
            // Adaptadores ELM327 BLE (FFE1) normalmente só aceitam escrita sem
            // resposta; o write() com resposta falha/trava e nenhum PID responde.
            await BleManager.writeWithoutResponse(
                this.connectedDeviceId,
                OBD_SERVICE_UUID,
                OBD_CHARACTERISTIC_UUID,
                byteArray
            );
        }
    }

    // <-- ATUALIZADO: Desconexão dupla
    async disconnect() {
        this.stopPolling();
        if (SIMULATION_MODE) {
            this.connectedDeviceId = null;
            this.activeConnection = null;
            return;
        }

        if (this.activeConnection === 'usb') {
            await UsbService.disconnect();
            this.supportedPids = null;
            this.connectedDeviceId = null;
            this.activeConnection = null;
        } else if (this.activeConnection === 'bluetooth' && this.connectedDeviceId) {
            this.disconnectListener?.remove();
            this.disconnectListener = null;
            this.notifyListener?.remove();
            this.notifyListener = null;
            await BleManager.disconnect(this.connectedDeviceId).catch(() => { });
            this.supportedPids = null;
            this.connectedDeviceId = null;
            this.activeConnection = null;
        }
    }

    // --- MOTOR DO SIMULADOR ---
    private generateMockResponse(command: string) {
        let response = '';
        const cleanCmd = command.replace('\r', '');

        if (cleanCmd === 'ATZ') {
            response = 'ELM327 v1.5';
        } else if (cleanCmd === '0100') {
            // Bitmask: 04, 05, 0B, 0C, 0D, 11 suportados
            response = '41 00 18 38 80 00';
        } else if (cleanCmd === '010C') {
            const rpm = Math.floor(Math.random() * (3500 - 800 + 1)) + 800;
            const value = rpm * 4;
            const A = Math.floor(value / 256).toString(16).padStart(2, '0').toUpperCase();
            const B = (value % 256).toString(16).padStart(2, '0').toUpperCase();
            response = `41 0C ${A} ${B}`;
        } else if (cleanCmd === '010D') {
            const speed = Math.floor(Math.random() * (100 - 40 + 1)) + 40;
            const A = speed.toString(16).padStart(2, '0').toUpperCase();
            response = `41 0D ${A}`;
        } else if (cleanCmd === '0105') {
            const temp = Math.floor(Math.random() * (95 - 85 + 1)) + 85;
            const A = (temp + 40).toString(16).padStart(2, '0').toUpperCase();
            response = `41 05 ${A}`;
        } else if (cleanCmd === '0111') {
            const throttle = Math.floor(Math.random() * 50);
            const A = Math.floor((throttle * 255) / 100).toString(16).padStart(2, '0').toUpperCase();
            response = `41 11 ${A}`;
        } else if (cleanCmd === '0104') {
            const load = Math.floor(Math.random() * (85 - 20 + 1)) + 20;
            const A = Math.floor((load * 255) / 100).toString(16).padStart(2, '0').toUpperCase();
            response = `41 04 ${A}`;
        } else if (cleanCmd === 'ATRV') {
            const volts = (Math.random() * (14.4 - 13.5) + 13.5).toFixed(1);
            response = `${volts}V`;
        } else if (cleanCmd === '010A') {
            const press = Math.floor(Math.random() * (400 - 300 + 1)) + 300;
            const A = Math.floor(press / 3).toString(16).padStart(2, '0').toUpperCase();
            response = `41 0A ${A}`;
        } else if (cleanCmd === '010B') {
            const map = Math.floor(Math.random() * (100 - 30 + 1)) + 30;
            const A = map.toString(16).padStart(2, '0').toUpperCase();
            response = `41 0B ${A}`;
        } else if (cleanCmd === '010E') {
            const advance = Math.floor(Math.random() * (40 - (-10) + 1)) + (-10);
            const A = Math.floor((advance + 64) * 2).toString(16).padStart(2, '0').toUpperCase();
            response = `41 0E ${A}`;
        } else if (cleanCmd === '010F') {
            const iat = Math.floor(Math.random() * (55 - 25 + 1)) + 25;
            const A = Math.floor(iat + 40).toString(16).padStart(2, '0').toUpperCase();
            response = `41 0F ${A}`;
        } else if (cleanCmd === '012F') {
            const level = Math.floor(Math.random() * (100 - 10 + 1)) + 10;
            const A = Math.floor((level * 255) / 100).toString(16).padStart(2, '0').toUpperCase();
            response = `41 2F ${A}`;
        } else if (cleanCmd === '0110') {
            const maf = Math.floor(Math.random() * (150 - 5 + 1)) + 5;
            const value = maf * 100;
            const A = Math.floor(value / 256).toString(16).padStart(2, '0').toUpperCase();
            const B = (value % 256).toString(16).padStart(2, '0').toUpperCase();
            response = `41 10 ${A} ${B}`;
        } else {
            response = 'OK';
        }

        this.handleIncomingChunk(response + '>');
    }
}

export const obdService = new OBDService();
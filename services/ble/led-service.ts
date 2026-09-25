import { LoggerService } from "../loggerService";
import BleManager, { bleEmitter } from "./ble-manager";

export const LED_UUIDS = {
  SERVICE: "0000ffe0-0000-1000-8000-00805f9b34fb",
  CHARACTERISTIC: "0000ffe1-0000-1000-8000-00805f9b34fb",
};

export interface LedDevice {
  id: string;
  name?: string;
}

export class LedService {
  private connectedDeviceId: string | null = null;
  private lastColor: string | null = null;
  private scanListener: any = null;
  private disconnectListener: any = null;

  async checkBluetoothState(): Promise<boolean> {
    const state = await BleManager.checkState();
    LoggerService.log("DEBUG", `[LED_SERVICE] Estado do Bluetooth nativo: ${state}`);
    return state === "on";
  }

  public isConnected(): boolean {
    return this.connectedDeviceId !== null;
  }

  scanForDevices(
    onDeviceFound: (device: LedDevice) => void,
    onError: (error: Error) => void,
    timeoutMs = 10000,
  ): void {
    LoggerService.log("INFO", "[LED_SCAN] Iniciando varredura BLE para Fita LED...");

    const timeoutId = setTimeout(() => {
      LoggerService.log("WARN", "[LED_SCAN] Tempo de varredura esgotado (Timeout).");
      this.scanListener?.remove();
      BleManager.stopScan();
    }, timeoutMs);

    this.scanListener?.remove();
    this.scanListener = bleEmitter.addListener(
      "BleManagerDiscoverPeripheral",
      (peripheral) => {
        if (peripheral) {
          const rawName = peripheral.name || peripheral.advertising?.localName || "SEM_NOME";
          const name = rawName.toLowerCase();

          LoggerService.log("DEBUG", `[LED_SCAN] Encontrado: ${rawName} | MAC: ${peripheral.id}`);

          const isLedDevice =
            name.includes("led") ||
            name.includes("triones") ||
            name.includes("hf") ||
            name.includes("sp") ||
            name.includes("el") ||
            name.includes("lamp") ||
            name.includes("light") ||
            name.includes("fita") ||
            name.includes("ble");

          if (isLedDevice) {
            LoggerService.log("INFO", `[LED_SCAN] -> Aprovado no filtro LED: ${rawName}`);
            onDeviceFound({
              id: peripheral.id,
              name: rawName,
            });
          }
        }
      },
    );

    BleManager.scan({
      serviceUUIDs: [],
      seconds: Math.floor(timeoutMs / 1000),
      allowDuplicates: false,
    }).catch((err) => {
      LoggerService.log("ERROR", `[LED_SCAN] Erro crítico ao iniciar Scan: ${err.message}`);
      onError(err as Error);
    });
  }

  stopScan(): void {
    LoggerService.log("INFO", "[LED_SCAN] Varredura interrompida manualmente.");
    this.scanListener?.remove();
    BleManager.stopScan();
  }

  async connectById(
    deviceId: string,
    onConnected: (device: LedDevice) => void,
    onError: (error: Error) => void,
  ): Promise<void> {
    this.stopScan();
    LoggerService.log("INFO", `[LED_CONN] Tentando conectar ao MAC: ${deviceId}`);

    try {
      await BleManager.connect(deviceId);
      LoggerService.log("INFO", `[LED_CONN] Conexão bruta estabelecida com ${deviceId}. Mapeando serviços...`);

      await BleManager.retrieveServices(deviceId);
      LoggerService.log("INFO", `[LED_CONN] Serviços mapeados com sucesso! Fita LED pronta.`);

      this.connectedDeviceId = deviceId;
      this.lastColor = null;

      this.disconnectListener?.remove();
      this.disconnectListener = bleEmitter.addListener(
        "BleManagerDisconnectPeripheral",
        (data) => {
          if (data.peripheral === this.connectedDeviceId) {
            LoggerService.log("WARN", "[LED_CONN] Conexão com a Fita LED foi perdida.");
            this.connectedDeviceId = null;
            this.lastColor = null;
          }
        },
      );

      onConnected({ id: deviceId });
    } catch (err: any) {
      LoggerService.log("ERROR", `[LED_CONN] Falha ao conectar no dispositivo ${deviceId}: ${err.message || err}`);
      this.connectedDeviceId = null;
      onError(err as Error);
    }
  }

  scanAndConnect(
    deviceName: string,
    onConnected: (device: LedDevice) => void,
    onError: (error: Error) => void,
    timeoutMs = 8000,
  ): void {
    LoggerService.log("INFO", `[LED_AUTO] Iniciando varredura focada no dispositivo: ${deviceName}`);

    if (!deviceName || deviceName.trim() === "") {
      this.scanForDevices(
        (device) => {
          this.stopScan();
          this.connectById(device.id, onConnected, onError);
        },
        onError,
        timeoutMs,
      );
      return;
    }

    const timeoutId = setTimeout(() => {
      LoggerService.log("ERROR", `[LED_AUTO] Timeout: A Fita LED '${deviceName}' não foi localizada no ar.`);
      this.scanListener?.remove();
      BleManager.stopScan();
      if (!this.connectedDeviceId) {
        onError(new Error("Timeout: Fita LED não encontrada."));
      }
    }, timeoutMs);

    this.scanListener?.remove();
    this.scanListener = bleEmitter.addListener(
      "BleManagerDiscoverPeripheral",
      async (peripheral) => {
        const peripheralName = peripheral.name || peripheral.advertising?.localName || "";
        LoggerService.log("DEBUG", `[LED_AUTO] Lendo: ${peripheralName || peripheral.id}`);

        if (
          peripheral &&
          (peripheralName.includes(deviceName) || peripheralName === deviceName)
        ) {
          LoggerService.log("INFO", `[LED_AUTO] Dispositivo alvo encontrado! Parando varredura...`);
          clearTimeout(timeoutId);
          this.scanListener?.remove();
          BleManager.stopScan();

          try {
            await BleManager.connect(peripheral.id);
            await BleManager.retrieveServices(peripheral.id);

            this.connectedDeviceId = peripheral.id;
            this.lastColor = null;

            this.disconnectListener?.remove();
            this.disconnectListener = bleEmitter.addListener(
              "BleManagerDisconnectPeripheral",
              (data) => {
                if (data.peripheral === this.connectedDeviceId) {
                  LoggerService.log("WARN", "[LED_AUTO] Fita LED desconectou.");
                  this.connectedDeviceId = null;
                  this.lastColor = null;
                }
              },
            );

            LoggerService.log("INFO", `[LED_AUTO] Conectado automaticamente à Fita LED ${peripheralName}`);
            onConnected({ id: peripheral.id, name: peripheral.name });
          } catch (err: any) {
            LoggerService.log("ERROR", `[LED_AUTO] Erro na conexão automática: ${err.message || err}`);
            this.connectedDeviceId = null;
            onError(err as Error);
          }
        }
      },
    );

    BleManager.scan({
      serviceUUIDs: [],
      seconds: Math.floor(timeoutMs / 1000),
      allowDuplicates: true,
    });
  }

  private async writeBytes(byteArray: number[], customUuid?: string): Promise<void> {
    if (!this.connectedDeviceId) return;

    const characteristic = customUuid || LED_UUIDS.CHARACTERISTIC;

    try {
      await BleManager.writeWithoutResponse(
        this.connectedDeviceId,
        LED_UUIDS.SERVICE,
        characteristic,
        byteArray,
      );
    } catch (error: any) {
      LoggerService.log("ERROR", `[LED_SERVICE] Falha ao enviar bytes: ${error.message || error}`);
      this.connectedDeviceId = null;
      this.lastColor = null;
    }
  }

  async setPower(powerOn: boolean): Promise<void> {
    const command = [0x7b, 0xff, 0x04, powerOn ? 0x03 : 0x02, 0xff, 0xff, 0xff, 0xff, 0xbf];
    await this.writeBytes(command);
  }

  async setRgbColor(r: number, g: number, b: number, force = false, uuid?: string): Promise<void> {
    const red = Math.max(0, Math.min(255, Math.floor(r)));
    const green = Math.max(0, Math.min(255, Math.floor(g)));
    const blue = Math.max(0, Math.min(255, Math.floor(b)));

    const colorKey = `${red},${green},${blue}`;

    if (!force && this.lastColor === colorKey) {
      return;
    }

    this.lastColor = colorKey;

    // Comando GRB ajustado anteriormente
    const command = [0x7b, 0xff, 0x07, green, red, blue, 0x00, 0xff, 0xbf];
    await this.writeBytes(command, uuid);
  }

  async updateShiftLight(
    rpm: number,
    redlineRpm: number,
    blinkIntervalMs: number,
    normalColor: [number, number, number],
    redlineColor: [number, number, number],
  ): Promise<void> {
    if (!this.connectedDeviceId) return;

    if (rpm < redlineRpm) {
      await this.setRgbColor(normalColor[0], normalColor[1], normalColor[2]);
      return;
    }

    const intervalSec = Math.max(0.02, blinkIntervalMs / 1000.0);
    const phase = Math.floor(Date.now() / 1000 / intervalSec) % 2;

    const [r, g, b] = phase === 0 ? redlineColor : [0, 0, 0];
    await this.setRgbColor(r, g, b);
  }

  async disconnect(): Promise<void> {
    if (this.connectedDeviceId) {
      try {
        LoggerService.log("INFO", "[LED_SERVICE] Desconectando hardware manualmente...");
        this.disconnectListener?.remove();
        await BleManager.disconnect(this.connectedDeviceId);
      } catch (err: any) {
        LoggerService.log("ERROR", `[LED_SERVICE] Erro ao tentar desconectar: ${err.message || err}`);
      } finally {
        this.connectedDeviceId = null;
        this.lastColor = null;
      }
    }
  }
}

export const ledService = new LedService();
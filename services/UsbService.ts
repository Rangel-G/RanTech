import { Subscription } from "expo-notifications";
import { UsbSerialManager } from "react-native-usb-serialport-for-android";
import { LoggerService } from "./loggerService";

export class UsbService {
    private static device: any = null;
    private static subscription: Subscription | null = null;

    /**
     * Lista e tenta conectar ao primeiro dispositivo USB serial compatível encontrado.
     */
    static async connect(baudRate: number = 38400): Promise<boolean> {
        try {
            LoggerService.log("INFO", "[UsbService] Procurando dispositivos USB conectados...");

            const devices = await UsbSerialManager.list();
            if (!devices || devices.length === 0) {
                LoggerService.log("WARN", "[UsbService] Nenhum dispositivo USB encontrado.");
                return false;
            }

            // Pega o primeiro dispositivo da lista (CH340, FTDI, PL2303, CP210x)
            const targetDevice = devices[0];
            LoggerService.log("INFO", `[UsbService] Dispositivo encontrado: ID Vendor ${targetDevice.vendorId}`);

            // Abre a porta serial com o Baud Rate configurado
            this.device = await UsbSerialManager.open(targetDevice.deviceId, {
                baudRate: baudRate,
                dataBits: 8,
                stopBits: 1,
                parity: 0,
            });

            LoggerService.log("INFO", "[UsbService] Porta USB aberta com sucesso!");
            return true;
        } catch (error: any) {
            LoggerService.log("ERROR", "[UsbService] Erro ao conectar via USB:", error?.message || error);
            return false;
        }
    }

    /**
     * Envia um comando de texto bruto para o adaptador OBD-II (ex: "ATZ\r", "010C\r")
     */
    static async sendCommand(command: string): Promise<void> {
        if (!this.device) {
            throw new Error("Porta USB não está aberta.");
        }
        const payload = command.endsWith("\r") ? command : command + "\r";
        await this.device.send(payload);
    }

    /**
     * Escuta os dados recebidos da porta USB
     */
    static startReading(onDataReceived: (data: string) => void) {
        if (!this.device) return;

        this.subscription = this.device.onReceived((event: { data: string }) => {
            if (event && event.data) {
                onDataReceived(event.data);
            }
        });
    }

    /**
     * Fecha a conexão USB de forma segura
     */
    static async disconnect() {
        try {
            if (this.subscription) {
                this.subscription.remove();
                this.subscription = null;
            }
            if (this.device) {
                await this.device.close();
                this.device = null;
                LoggerService.log("INFO", "[UsbService] Porta USB fechada com sucesso.");
            }
        } catch (error: any) {
            LoggerService.log("ERROR", "[UsbService] Erro ao fechar porta USB:", error?.message || error);
        }
    }
}
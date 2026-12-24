import React, { createContext, ReactNode, useContext, useEffect, useState } from 'react';
import { OBDDevice, obdService } from '../services/obdService';
import { SettingsStorage } from '../services/storage/settings-storage'; // <-- Importa o storage para ler a preferência de conexão

export type ConnectionStatus = 'DISCONNECTED' | 'SCANNING' | 'CONNECTING' | 'CONNECTED' | 'ERROR';

interface ConnectionContextData {
    status: ConnectionStatus;
    scannedDevices: OBDDevice[];
    connectedDevice: OBDDevice | null;
    errorMessage: string | null;
    startScan: () => void;
    stopScan: () => void;
    connect: (deviceId?: string) => Promise<void>; // <-- Agora o deviceId é opcional para o caso do USB automático
    disconnect: () => void;
}

const ConnectionContext = createContext<ConnectionContextData>({} as ConnectionContextData);

export const ConnectionProvider = ({ children }: { children: ReactNode }) => {
    const [status, setStatus] = useState<ConnectionStatus>('DISCONNECTED');
    const [scannedDevices, setScannedDevices] = useState<OBDDevice[]>([]);
    const [connectedDevice, setConnectedDevice] = useState<OBDDevice | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    const handleDeviceFound = (device: OBDDevice) => {
        setScannedDevices(prev => {
            if (prev.find(d => d.id === device.id)) return prev;
            return [...prev, device];
        });
    };

    const startScan = () => {
        setStatus('SCANNING');
        setScannedDevices([]);
        setErrorMessage(null);

        obdService.startScan(handleDeviceFound, (error) => {
            setStatus('ERROR');
            setErrorMessage(error.message);
        });
    };

    const stopScan = () => {
        obdService.stopScan();
        if (status === 'SCANNING') {
            setStatus('DISCONNECTED');
        }
    };

    const connect = async (deviceId?: string) => {
        try {
            setStatus('CONNECTING');
            setErrorMessage(null);

            // Lê as configurações salvas do usuário para saber se é USB ou Bluetooth
            const obdSettings = await SettingsStorage.getObdSettings();
            const connectionType = (obdSettings.connectionType === 'usb') ? 'usb' : 'bluetooth';

            // Se for USB, o ID do dispositivo pode ser gerado automaticamente pelo serviço
            const targetId = deviceId || (connectionType === 'usb' ? 'USB_HOST' : '');

            const device = await obdService.connectToDevice(targetId, connectionType);

            setConnectedDevice(device);
            setStatus('CONNECTED');
        } catch (error: any) {
            console.error("Falha ao conectar", error);
            setStatus('ERROR');
            setErrorMessage(error.message || 'Falha ao conectar ao adaptador OBD2.');
        }
    };

    const disconnect = () => {
        obdService.disconnect();
        setConnectedDevice(null);
        setStatus('DISCONNECTED');
    };

    // Queda espontânea do BLE: sai de CONNECTED em vez de congelar a tela
    // no último valor como se estivesse tudo bem.
    useEffect(() => {
        obdService.setOnDisconnected((reason) => {
            setConnectedDevice(null);
            setStatus('ERROR');
            setErrorMessage(reason);
        });
        return () => obdService.setOnDisconnected(null);
    }, []);

    // Auto-Conexão USB caso o app abra nativamente pelo Intent do Android
    useEffect(() => {
        async function checkAutoConnectUsb() {
            try {
                const obdSettings = await SettingsStorage.getObdSettings();
                if (obdSettings.connectionType === 'usb') {
                    console.log("[ConnectionContext] Tentando auto-conexão USB inicial...");
                    await connect(); // Tenta abrir a porta USB serial configurada
                }
            } catch (err) {
                console.warn("[ConnectionContext] Auto-conexão USB ignorada:", err);
            }
        }

        checkAutoConnectUsb();

        return () => {
            obdService.stopScan();
            obdService.disconnect();
        };
    }, []);

    return (
        <ConnectionContext.Provider
            value={{
                status,
                scannedDevices,
                connectedDevice,
                errorMessage,
                startScan,
                stopScan,
                connect,
                disconnect,
            }}
        >
            {children}
        </ConnectionContext.Provider>
    );
};

export const useConnection = () => {
    const context = useContext(ConnectionContext);
    if (!context) {
        throw new Error('useConnection deve ser usado dentro de um ConnectionProvider');
    }
    return context;
};
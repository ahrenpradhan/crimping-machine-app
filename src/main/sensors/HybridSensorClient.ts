import type { AnalogChannel, ConnectionStatus } from '../../shared/types';
import type { IModbusClient } from '../modbus/ModbusClient';
import type { IDisplacementSource } from './ArduinoLinearClient';

/**
 * Combines a standalone displacement source (e.g. Arduino Leonardo reading the
 * TEX 0075 linear transducer) with another source for pressure (simulated or
 * Modbus RTU), so SensorManager and CrimpController keep working unchanged.
 */
export class HybridSensorClient implements IModbusClient {
  constructor(
    private readonly displacementSource: IDisplacementSource,
    private readonly pressureSource: IModbusClient,
  ) {}

  async connect(): Promise<void> {
    if (this.pressureSource.getConnectionStatus() !== 'connected') {
      await this.pressureSource.connect();
    }
    if (this.displacementSource.getConnectionStatus() !== 'connected') {
      await this.displacementSource.connect();
    }
  }

  async disconnect(): Promise<void> {
    await Promise.all([
      this.displacementSource.disconnect(),
      this.pressureSource.disconnect(),
    ]);
  }

  async readRegister(address: number): Promise<number> {
    return this.pressureSource.readRegister(address);
  }

  async readAnalogInput(channel: AnalogChannel): Promise<number> {
    if (channel === 'displacement') {
      return this.displacementSource.readDisplacementRaw();
    }
    return this.pressureSource.readAnalogInput('pressure');
  }

  async readAnalogInputs(): Promise<Record<AnalogChannel, number>> {
    const pressure = await this.pressureSource.readAnalogInput('pressure');
    const displacement = this.displacementSource.readDisplacementRaw();
    return { displacement, pressure };
  }

  getConnectionStatus(): ConnectionStatus {
    const disp = this.displacementSource.getConnectionStatus();
    const pres = this.pressureSource.getConnectionStatus();
    if (disp === 'connected' && pres === 'connected') return 'connected';
    if (disp === 'error' || pres === 'error') return 'error';
    if (disp === 'connecting' || pres === 'connecting') return 'connecting';
    return 'disconnected';
  }
}

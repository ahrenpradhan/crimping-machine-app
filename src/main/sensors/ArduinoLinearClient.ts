import type { ConnectionStatus } from '../../shared/types';
import { ARDUINO } from '../config';

export interface ArduinoSerialSettings {
  path: string;
  baudRate: number;
  staleTimeoutMs: number;
  firstReadingTimeoutMs?: number;
}

/**
 * Parses one line emitted by the Arduino linear-transducer sketch:
 *   "ADC: 1023 | Pin V: 5.00 V | Stroke: 75.00 mm"
 * Also accepts a bare integer ADC reading (e.g. "512") if the sketch is
 * later simplified for a higher update rate.
 *
 * Returns the raw 10-bit ADC count (0..maxRaw), or null for unrelated lines.
 */
export function parseArduinoAdcLine(line: string, maxRaw = 1023): number | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const formatted = /^ADC:\s*(\d+)\b/i.exec(trimmed);
  const rawText = formatted ? formatted[1] : /^\d+$/.test(trimmed) ? trimmed : null;
  if (!rawText) return null;

  const raw = Number.parseInt(rawText, 10);
  if (!Number.isInteger(raw) || raw < 0 || raw > maxRaw) return null;
  return raw;
}

/** Interface for the displacement half of HybridSensorClient. */
export interface IDisplacementSource {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  readDisplacementRaw(): number;
  getConnectionStatus(): ConnectionStatus;
}

/**
 * Reads raw 10-bit ADC counts from the Arduino Leonardo over USB serial.
 *
 * Uses an event-driven ReadlineParser so SensorManager's 100 Hz polling loop
 * never blocks waiting on the Arduino's print interval (currently 200 ms).
 * `serialport` is loaded dynamically so simulation mode never touches native
 * serial-port bindings.
 */
export class ArduinoLinearClient implements IDisplacementSource {
  // Typed loosely on purpose: serialport is only loaded when hardware is used.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private port: any = null;
  private status: ConnectionStatus = 'disconnected';
  private lastError: string | null = null;
  private latestRaw: number | null = null;
  private lastReceivedAt: number | null = null;
  private cancelFirstReadingWait: ((err: Error) => void) | null = null;

  constructor(private readonly serial: ArduinoSerialSettings = ARDUINO) {}

  async connect(): Promise<void> {
    if (this.status === 'connected' || this.status === 'connecting') return;
    this.status = 'connecting';
    this.latestRaw = null;
    this.lastReceivedAt = null;

    let openedPort: any = null;
    try {
      const mod = await import('serialport');
      const SerialPort = mod.SerialPort;
      const ReadlineParser = mod.ReadlineParser;

      const port = new SerialPort({
        path: this.serial.path,
        baudRate: this.serial.baudRate,
        autoOpen: false,
      });

      await new Promise<void>((resolve, reject) => {
        port.open((err: Error | null | undefined) => {
          if (err) reject(err);
          else resolve();
        });
      });
      openedPort = port;

      // Arduino Leonardo (native USB CDC) often waits for DTR before streaming.
      await new Promise<void>((resolve) => {
        try {
          port.set({ dtr: true, rts: true }, () => resolve());
        } catch {
          resolve();
        }
      });

      const firstReadingTimeoutMs = this.serial.firstReadingTimeoutMs ?? 2500;
      const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));

      let onFirstReading: (() => void) | null = null;
      parser.on('data', (line: string | Buffer) => {
        const raw = parseArduinoAdcLine(typeof line === 'string' ? line : line.toString('utf8'));
        if (raw !== null) {
          this.latestRaw = raw;
          this.lastReceivedAt = performance.now();
          onFirstReading?.();
          onFirstReading = null;
        }
      });

      port.on('close', () => {
        this.port = null;
        this.latestRaw = null;
        this.lastReceivedAt = null;
        this.status = 'disconnected';
        this.cancelFirstReadingWait?.(new Error('Serial port closed'));
      });
      port.on('error', (err: Error) => {
        this.lastError = err.message;
      });

      this.port = port;

      // Wait for the first valid reading (sketch prints every ~200 ms) so
      // SensorManager does not latch a startup FAULT before the first line arrives.
      if (this.latestRaw === null) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            onFirstReading = null;
            this.cancelFirstReadingWait = null;
            reject(
              new Error(
                `No valid reading received within ${firstReadingTimeoutMs} ms`,
              ),
            );
          }, firstReadingTimeoutMs);

          onFirstReading = () => {
            clearTimeout(timer);
            this.cancelFirstReadingWait = null;
            resolve();
          };
          this.cancelFirstReadingWait = (err: Error) => {
            clearTimeout(timer);
            onFirstReading = null;
            this.cancelFirstReadingWait = null;
            reject(err);
          };
        });
      }

      this.lastError = null;
      this.status = 'connected';
      console.log(
        `[Arduino] connected on ${this.serial.path} @ ${this.serial.baudRate} baud`,
      );
    } catch (err) {
      if (openedPort) {
        await new Promise<void>((resolve) => {
          try {
            if (openedPort.isOpen) openedPort.close(() => resolve());
            else resolve();
          } catch {
            resolve();
          }
        });
      }
      this.port = null;
      this.latestRaw = null;
      this.lastReceivedAt = null;
      this.status = 'error';
      const rawMessage = err instanceof Error ? err.message : String(err);
      const busyHint = /access denied|busy|lock|resource/i.test(rawMessage)
        ? ' (close Arduino IDE Serial Monitor if it is open)'
        : '';
      this.lastError = `${rawMessage}${busyHint}`;
      throw new Error(`Arduino connect failed (${this.serial.path}): ${this.lastError}`);
    }
  }

  async disconnect(): Promise<void> {
    this.cancelFirstReadingWait?.(new Error('Disconnected'));
    const port = this.port;
    this.port = null;
    this.latestRaw = null;
    this.lastReceivedAt = null;
    this.status = 'disconnected';
    if (!port) return;
    await new Promise<void>((resolve) => {
      try {
        if (port.isOpen) {
          port.close(() => resolve());
        } else {
          resolve();
        }
      } catch {
        resolve();
      }
    });
  }

  readDisplacementRaw(): number {
    if (this.status !== 'connected') {
      throw new Error('Arduino not connected');
    }
    if (this.latestRaw === null || this.lastReceivedAt === null) {
      throw new Error(`Waiting for first reading from Arduino (${this.serial.path})`);
    }
    const ageMs = performance.now() - this.lastReceivedAt;
    if (ageMs > this.serial.staleTimeoutMs) {
      throw new Error(
        `Arduino reading stale (${Math.round(ageMs)} ms since last line on ${this.serial.path})`,
      );
    }
    return this.latestRaw;
  }

  getConnectionStatus(): ConnectionStatus {
    return this.status;
  }

  getLastError(): string | null {
    return this.lastError;
  }
}

import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import axios from 'axios';
import Database from 'better-sqlite3';
import { join } from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';

const HCM_URL = 'http://localhost:4000';
const DB_PATH = process.env.NODE_ENV === 'test'
  ? ':memory:'
  : join(process.cwd(), 'data', 'timeoff.db');

@Injectable()
export class AppService implements OnModuleInit, OnModuleDestroy {
  private db: Database.Database;
  private locks: Set<string> = new Set();

  onModuleInit() {
    if (DB_PATH !== ':memory:') {
      const dataDir = join(process.cwd(), 'data');
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir);
      }
    }

    this.db = new Database(DB_PATH);
    this.initTables();
  }

  onModuleDestroy() {
    this.db.close();
  }

  private initTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS balances (
        employeeId TEXT,
        locationId TEXT,
        balance REAL,
        version INTEGER DEFAULT 0,
        PRIMARY KEY (employeeId, locationId)
      );
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        employeeId TEXT,
        locationId TEXT,
        days REAL,
        status TEXT,
        createdAt TEXT
      );
    `);
  }

  private acquireLock(key: string): boolean {
    if (this.locks.has(key)) return false;
    this.locks.add(key);
    return true;
  }

  private releaseLock(key: string) {
    this.locks.delete(key);
  }

  async getBalance(employeeId: string, locationId: string) {
    // CORE RULE: Never trust local DB - always validate with HCM
    try {
      const hcmResponse = await axios.get(`${HCM_URL}/hcm/balance`, {
        params: { employeeId, locationId },
      });
      return {
        employeeId,
        locationId,
        balance: hcmResponse.data.balance,
        source: 'hcm',
      };
    } catch (error) {
      const local = this.db.prepare(
        'SELECT balance FROM balances WHERE employeeId = ? AND locationId = ?'
      ).get(employeeId, locationId) as { balance: number } | undefined;

      if (local) {
        return {
          employeeId,
          locationId,
          balance: local.balance,
          source: 'local-fallback',
        };
      }
      return { employeeId, locationId, balance: 0, source: 'local-fallback' };
    }
  }

  async requestTimeOff(employeeId: string, locationId: string, days: number) {
    // Validate input
    if (!employeeId || !locationId || !days || days <= 0) {
      return { success: false, error: 'Invalid input: employeeId, locationId, and positive days required' };
    }
    
    const lockKey = `${employeeId}:${locationId}`;
    if (!this.acquireLock(lockKey)) {
      return { success: false, error: 'Request already in progress for this employee/location' };
    }

    let hcmApproved = false;
    let hcmBalance = 0;

    try {
      // DEFENSIVE: Local pre-check (Fail fast if local cache says no)
      const local = this.db.prepare(
        'SELECT balance FROM balances WHERE employeeId = ? AND locationId = ?'
      ).get(employeeId, locationId) as { balance: number } | undefined;

      if (local && local.balance < days) {
        this.releaseLock(lockKey);
        return {
          success: false,
          error: 'Insufficient balance (Local Cache Check)',
          balance: local.balance,
          requested: days
        };
      }

      // CORE RULE: Always validate with HCM before approving
      // Call HCM to validate and request
      const hcmResponse = await axios.post(`${HCM_URL}/hcm/request`, {
        employeeId,
        locationId,
        days,
      });

      hcmApproved = hcmResponse.data.approved;
      hcmBalance = hcmResponse.data.balance;
    } catch (error) {
      // HCM call failed (network error, HCM server down, etc.)
      this.releaseLock(lockKey);
      return {
        success: false,
        error: 'HCM validation failed: ' + (error instanceof Error ? error.message : 'Unknown error'),
      };
    }

    if (!hcmApproved) {
      this.db.prepare(
        'INSERT INTO requests (id, employeeId, locationId, days, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(randomUUID(), employeeId, locationId, days, 'rejected', new Date().toISOString());

      this.releaseLock(lockKey);
      return {
        success: false,
        error: 'Insufficient balance in HCM',
        balance: hcmBalance,
        requested: days,
      };
    }

    const requestId = randomUUID();
    this.db.prepare(
      'INSERT INTO requests (id, employeeId, locationId, days, status, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(requestId, employeeId, locationId, days, 'approved', new Date().toISOString());

    this.db.prepare(
      'INSERT INTO balances (employeeId, locationId, balance, version) VALUES (?, ?, ?, 1) ON CONFLICT(employeeId, locationId) DO UPDATE SET balance = excluded.balance, version = version + 1'
    ).run(employeeId, locationId, hcmBalance);

    this.releaseLock(lockKey);
    return {
      success: true,
      requestId,
      status: 'approved',
      balance: hcmBalance,
      days,
    };
  }

  async syncFromHCM() {
    // Sync entire corpus from HCM
    try {
      const hcmResponse = await axios.post(`${HCM_URL}/hcm/update-balance`, {});
      const balances = hcmResponse.data.balances;

      const upsert = this.db.prepare(
        'INSERT INTO balances (employeeId, locationId, balance, version) VALUES (?, ?, ?, 1) ON CONFLICT(employeeId, locationId) DO UPDATE SET balance = excluded.balance, version = version + 1'
      );

      const transaction = this.db.transaction((data) => {
        for (const b of data) upsert.run(b.employeeId, b.locationId, b.balance);
      });
      transaction(balances);

      return {
        success: true,
        synced: balances.length,
        balances,
      };
    } catch (error) {
      return {
        success: false,
        error: 'Sync failed: ' + (error instanceof Error ? error.message : 'Unknown error'),
      };
    }
  }
}
import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('AppService (Integration)', () => {
  let service: AppService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [AppService],
    }).compile();

    service = module.get<AppService>(AppService);
    service.onModuleInit();
    jest.clearAllMocks();
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  // ─── Input Validation ────────────────────────────────────────────────────────

  describe('Input Validation', () => {
    it('should reject requests with zero days', async () => {
      const result = await service.requestTimeOff('emp1', 'loc1', 0);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid input');
    });

    it('should reject requests with negative days', async () => {
      const result = await service.requestTimeOff('emp1', 'loc1', -3);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid input');
    });

    it('should reject requests with missing employeeId', async () => {
      const result = await service.requestTimeOff('', 'loc1', 5);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid input');
    });

    it('should reject requests with missing locationId', async () => {
      const result = await service.requestTimeOff('emp1', '', 5);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid input');
    });
  });

  // ─── Happy Path ──────────────────────────────────────────────────────────────

  it('should approve time-off when HCM returns success', async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: { approved: true, balance: 8 }
    });

    const result = await service.requestTimeOff('emp001', 'loc001', 2);

    expect(result.success).toBe(true);
    expect(result.balance).toBe(8);
    expect(result.status).toBe('approved');
  });

  it('should update local SQLite after HCM approval', async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: { approved: true, balance: 8 }
    });
    await service.requestTimeOff('emp_cache', 'loc001', 2);

    // Simulate HCM going offline — local cache should reflect updated balance
    mockedAxios.get.mockRejectedValueOnce(new Error('Network Error'));
    const local = await service.getBalance('emp_cache', 'loc001');
    expect(local.source).toBe('local-fallback');
    expect(local.balance).toBe(8);
  });

  // ─── HCM Rejection ───────────────────────────────────────────────────────────

  it('should reject time-off when HCM reports insufficient balance', async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: { approved: false, balance: 5 }
    });

    const result = await service.requestTimeOff('emp001', 'loc001', 10);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Insufficient balance');
  });

  // ─── Defensive Local Pre-check ───────────────────────────────────────────────

  it('should reject early using local cache without calling HCM', async () => {
    // Populate local cache with balance of 3
    mockedAxios.post.mockResolvedValueOnce({
      data: { balances: [{ employeeId: 'emp_pre', locationId: 'loc1', balance: 3 }] }
    });
    await service.syncFromHCM();

    // Request 10 days — should fail fast before hitting HCM
    const result = await service.requestTimeOff('emp_pre', 'loc1', 10);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Local Cache Check');
    // HCM request endpoint should NOT have been called
    expect(mockedAxios.post).toHaveBeenCalledTimes(1); // only the sync call
  });

  // ─── HCM Offline / Fallback ──────────────────────────────────────────────────

  it('should fallback to SQLite when HCM is offline for getBalance', async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: { balances: [{ employeeId: 'offline_user', locationId: 'loc1', balance: 50 }] }
    });
    await service.syncFromHCM();

    mockedAxios.get.mockRejectedValueOnce(new Error('Network Error'));
    const result = await service.getBalance('offline_user', 'loc1');

    expect(result.source).toBe('local-fallback');
    expect(result.balance).toBe(50);
  });

  it('should return balance from HCM when HCM is available', async () => {
    mockedAxios.get.mockResolvedValueOnce({ data: { balance: 10 } });

    const result = await service.getBalance('emp001', 'loc001');

    expect(result.source).toBe('hcm');
    expect(result.balance).toBe(10);
  });

  it('should return zero balance when HCM offline and no local record exists', async () => {
    mockedAxios.get.mockRejectedValueOnce(new Error('Network Error'));

    const result = await service.getBalance('unknown_emp', 'unknown_loc');

    expect(result.source).toBe('local-fallback');
    expect(result.balance).toBe(0);
  });

  it('should fail request when HCM call throws a network error', async () => {
    mockedAxios.post.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const result = await service.requestTimeOff('emp001', 'loc001', 2);

    expect(result.success).toBe(false);
    expect(result.error).toContain('HCM validation failed');
  });

  // ─── Sync ────────────────────────────────────────────────────────────────────

  it('should sync all balances from HCM batch endpoint', async () => {
    const mockData = [
      { employeeId: 'sync1', locationId: 'loc1', balance: 10 },
      { employeeId: 'sync2', locationId: 'loc1', balance: 20 },
    ];
    mockedAxios.post.mockResolvedValueOnce({ data: { balances: mockData } });

    const result = await service.syncFromHCM();

    expect(result.success).toBe(true);
    expect(result.synced).toBe(2);
  });

  it('should persist synced balances into local SQLite', async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: { balances: [{ employeeId: 'sync_emp', locationId: 'loc1', balance: 15 }] }
    });
    await service.syncFromHCM();

    mockedAxios.get.mockRejectedValueOnce(new Error('Network Error'));
    const balance = await service.getBalance('sync_emp', 'loc1');
    expect(balance.balance).toBe(15);
  });

  it('should return error when HCM batch endpoint is unreachable', async () => {
    mockedAxios.post.mockRejectedValueOnce(new Error('Connection refused'));

    const result = await service.syncFromHCM();

    expect(result.success).toBe(false);
    expect(result.error).toContain('Sync failed');
  });

  // ─── Concurrency / Lock ──────────────────────────────────────────────────────

  it('should block concurrent requests for the same employee/location', async () => {
    mockedAxios.post.mockImplementation(() =>
      new Promise(resolve => setTimeout(() => resolve({ data: { approved: true, balance: 5 } }), 100))
    );

    const [res1, res2] = await Promise.all([
      service.requestTimeOff('race1', 'loc1', 1),
      service.requestTimeOff('race1', 'loc1', 1),
    ]);

    const successCount = [res1, res2].filter(r => r.success).length;
    const lockedCount = [res1, res2].filter(r => !r.success && r.error?.includes('already in progress')).length;
    expect(successCount).toBe(1);
    expect(lockedCount).toBe(1);
  });

  it('should release lock after successful request allowing a follow-up request', async () => {
    mockedAxios.post
      .mockResolvedValueOnce({ data: { approved: true, balance: 8 } })
      .mockResolvedValueOnce({ data: { approved: true, balance: 6 } });

    const res1 = await service.requestTimeOff('emp_seq', 'loc1', 2);
    expect(res1.success).toBe(true);

    const res2 = await service.requestTimeOff('emp_seq', 'loc1', 2);
    expect(res2.success).toBe(true);
  });

  it('should release lock after HCM rejection allowing a retry', async () => {
    mockedAxios.post
      .mockResolvedValueOnce({ data: { approved: false, balance: 1 } })
      .mockResolvedValueOnce({ data: { approved: true, balance: 0 } });

    const res1 = await service.requestTimeOff('emp_retry', 'loc1', 5);
    expect(res1.success).toBe(false);

    const res2 = await service.requestTimeOff('emp_retry', 'loc1', 1);
    expect(res2.success).toBe(true);
  });

  it('should release lock after HCM network error allowing a retry', async () => {
    mockedAxios.post
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({ data: { approved: true, balance: 5 } });

    const res1 = await service.requestTimeOff('emp_net', 'loc1', 2);
    expect(res1.success).toBe(false);

    const res2 = await service.requestTimeOff('emp_net', 'loc1', 2);
    expect(res2.success).toBe(true);
  });

  // ─── External Balance Updates (work anniversary / year-start) ────────────────

  it('should reflect externally updated HCM balance without local sync', async () => {
    // Initial local state: 5 days
    mockedAxios.post.mockResolvedValueOnce({
      data: { balances: [{ employeeId: 'emp_anniv', locationId: 'loc1', balance: 5 }] }
    });
    await service.syncFromHCM();

    // HCM grants 10 more days externally (work anniversary) — local still shows 5
    // getBalance always hits HCM first, so it should return the new value
    mockedAxios.get.mockResolvedValueOnce({ data: { balance: 15 } });
    const result = await service.getBalance('emp_anniv', 'loc1');

    expect(result.source).toBe('hcm');
    expect(result.balance).toBe(15);
  });
});

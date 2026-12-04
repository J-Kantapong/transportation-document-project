import { afterTransferBlockReason, isAfterTransfer, mayContinueAfterTransfer, needsAfterTransferChoice } from './after-transfer.js';
import { waitsFor, type OpenVehicle } from '../overview/overview-process.js';
import { getSubmitBlockReason } from '../document-submission/submission-eligibility.js';
import { deliveryKind } from '../delivery/delivery.service.js';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe('after-transfer - จดต่อ / ส่งคืนลูกค้าหลังแจ้งย้าย (ผู้ใช้ 2026-12-02)', () => {
  it('ต้องเลือกเฉพาะงานแจ้งย้าย (ไม่ใช่กรุงเทพฯ)', () => {
    expect(needsAfterTransferChoice('นครราชสีมา')).toBe(true);
    expect(needsAfterTransferChoice('สมุทรปราการ')).toBe(true);
    expect(needsAfterTransferChoice('กรุงเทพมหานคร')).toBe(false);
    expect(needsAfterTransferChoice(null)).toBe(false);
  });

  it('เดินต่อได้เมื่อเป็นตัดบัญชี หรือเลือกจดต่อแล้ว', () => {
    expect(mayContinueAfterTransfer({ registrationProvince: 'กรุงเทพมหานคร', afterTransfer: null })).toBe(true);
    expect(mayContinueAfterTransfer({ registrationProvince: 'นครราชสีมา', afterTransfer: 'CONTINUE' })).toBe(true);
    expect(mayContinueAfterTransfer({ registrationProvince: 'นครราชสีมา', afterTransfer: null })).toBe(false);
    expect(mayContinueAfterTransfer({ registrationProvince: 'นครราชสีมา', afterTransfer: 'RETURN' })).toBe(false);
    expect(afterTransferBlockReason({ registrationProvince: 'สมุทรปราการ', afterTransfer: null })).toContain('ยังไม่ได้เลือก');
    expect(afterTransferBlockReason({ registrationProvince: 'สมุทรปราการ', afterTransfer: 'RETURN' })).toContain('ส่งคืนลูกค้า');
  });

  it('รับเฉพาะค่า CONTINUE / RETURN', () => {
    expect(isAfterTransfer('CONTINUE')).toBe(true);
    expect(isAfterTransfer('RETURN')).toBe(true);
    expect(isAfterTransfer('return')).toBe(false);
    expect(isAfterTransfer(undefined)).toBe(false);
  });

  it('ยื่นเอกสาร / ส่งซับไม่ได้จนกว่าจะเลือกจดต่อ', () => {
    const base = {
      registrationProvince: 'นครราชสีมา',
      transferDone: true,
      transferCompletedDate: d('2026-11-24'),
      inspectionSentDate: null,
      inspectionResult: null,
      inspectionResultDate: null,
      activeSubmissionStatus: null,
    };
    const day = d('2026-12-02');
    expect(getSubmitBlockReason({ ...base, afterTransfer: null }, day)).toContain('ยังไม่ได้เลือก');
    expect(getSubmitBlockReason({ ...base, afterTransfer: 'RETURN' }, day)).toContain('ส่งคืนลูกค้า');
    expect(getSubmitBlockReason({ ...base, afterTransfer: 'CONTINUE' }, day)).toBeNull();
  });

  it('รถส่งคืนลูกค้าส่งงานครั้งเดียวจบ (ไม่มีป้ายค้าง)', () => {
    expect(deliveryKind({ deliveredDate: null, plateReceivedDate: null, plateDeliveredDate: null, plateNotRequired: true })).toBe('NO_PLATE');
    expect(deliveryKind({ deliveredDate: d('2026-12-02'), plateReceivedDate: null, plateDeliveredDate: null, plateNotRequired: true })).toBe('DONE');
  });
});

describe('waitsFor - หลังแจ้งย้าย', () => {
  const vehicle = (o: Partial<OpenVehicle>): OpenVehicle => ({
    id: 'v1',
    date: d('2026-11-20'),
    body: 'รย.1-เก๋ง 2 ตอน',
    registrationProvince: 'นครราชสีมา',
    transferDone: true,
    transferCompletedDate: d('2026-11-24'),
    inspectionSentDate: null,
    inspectionResult: null,
    inspectionResultDate: null,
    inspectionFailRemark: null,
    plateReceivedDate: null,
    bookReceivedDate: null,
    deliveredDate: null,
    plateDeliveredDate: null,
    latestSubmission: null,
    hasPendingPlateSwap: false,
    billed: false,
    ...o,
  });

  it('ยังไม่เลือก = รอที่หน้าแจ้งย้าย (ไม่หายเงียบในคิวส่งซับ)', () => {
    const [w] = waitsFor(vehicle({ afterTransfer: null }), '2026-12-02');
    expect(w.stage).toBe('transfer');
    expect(w.reason).toContain('รอเลือก');
  });

  it('จดต่อ = เส้นทางเดิม (ส่งซับ)', () => {
    expect(waitsFor(vehicle({ afterTransfer: 'CONTINUE' }), '2026-12-02').map((w) => w.stage)).toEqual(['submit']);
  });

  it('ส่งคืนลูกค้า = รอออกใบส่งงาน แล้วรอวางบิล', () => {
    const [w] = waitsFor(vehicle({ afterTransfer: 'RETURN', returnedToCustomerDate: d('2026-11-25') }), '2026-12-02');
    expect(w).toMatchObject({ stage: 'delivery', since: '2026-11-25' });
    const delivered = waitsFor(vehicle({ afterTransfer: 'RETURN', deliveredDate: d('2026-11-26') }), '2026-12-02');
    expect(delivered.map((x) => x.stage)).toEqual(['billing']);
  });
});

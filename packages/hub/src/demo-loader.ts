/**
 * Dynamic loader for `--demo` mode modules so production hub startup never loads or parses demo generators/fixtures.
 */
import type * as DemoMod from './demo.ts';
import type * as DemoHtmlMod from './mail/demo-html.ts';
import type * as FakeMailMod from './mail/fake.ts';
import type * as ApprovalsDemoMod from './approvals-demo.ts';
import type * as FakeNoticesMod from './notices/fake.ts';
import type * as DemoCalibrationMod from './demo-calibration.ts';
import type * as DemoCallsMod from './democalls.ts';

interface DemoRuntime {
  applyDemoOverlay: typeof DemoMod.applyDemoOverlay;
  createDemoAccounts: typeof DemoMod.createDemoAccounts;
  DEMO_MAIL_ACCOUNT: typeof DemoMod.DEMO_MAIL_ACCOUNT;
  demoFactory: typeof DemoMod.demoFactory;
  seedDemoMail: typeof DemoMod.seedDemoMail;
  demoMailImages: typeof DemoHtmlMod.demoMailImages;
  FakeMailBackend: typeof FakeMailMod.FakeMailBackend;
  DemoApprovalLink: typeof ApprovalsDemoMod.DemoApprovalLink;
  seedDemoApprovals: typeof ApprovalsDemoMod.seedDemoApprovals;
  FakeNoticeSource: typeof FakeNoticesMod.FakeNoticeSource;
  seedDemoNotices: typeof FakeNoticesMod.seedDemoNotices;
  seedDemoCalibration: typeof DemoCalibrationMod.seedDemoCalibration;
  demoCallRoom: typeof DemoCallsMod.demoCallRoom;
}

export async function loadDemoRuntime(): Promise<DemoRuntime> {
  const [demo, demoHtml, fakeMail, approvalsDemo, fakeNotices, demoCal, demoCalls] = await Promise.all([
    import('./demo.ts'),
    import('./mail/demo-html.ts'),
    import('./mail/fake.ts'),
    import('./approvals-demo.ts'),
    import('./notices/fake.ts'),
    import('./demo-calibration.ts'),
    import('./democalls.ts'),
  ]);
  return {
    applyDemoOverlay: demo.applyDemoOverlay,
    createDemoAccounts: demo.createDemoAccounts,
    DEMO_MAIL_ACCOUNT: demo.DEMO_MAIL_ACCOUNT,
    demoFactory: demo.demoFactory,
    seedDemoMail: demo.seedDemoMail,
    demoMailImages: demoHtml.demoMailImages,
    FakeMailBackend: fakeMail.FakeMailBackend,
    DemoApprovalLink: approvalsDemo.DemoApprovalLink,
    seedDemoApprovals: approvalsDemo.seedDemoApprovals,
    FakeNoticeSource: fakeNotices.FakeNoticeSource,
    seedDemoNotices: fakeNotices.seedDemoNotices,
    seedDemoCalibration: demoCal.seedDemoCalibration,
    demoCallRoom: demoCalls.demoCallRoom,
  };
}

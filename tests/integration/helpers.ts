import { PrismaClient } from '@prisma/client';
import { runNextExecution } from '@eimax/workflow-runtime';
import { isTerminalStatus } from '@eimax/workflow-schema';
/** Processa a fila até a execução terminar (COMPLETED, FAILED, CANCELED ou CRASHED). */
export async function waitForExecution(id: string) {
  const db = new PrismaClient({
    datasources: {
      db: {
        url:
          process.env.DATABASE_URL ??
          'postgresql://eimax:eimax_local_only@127.0.0.1:55432/eimax_test?schema=public',
      },
    },
  });
  try {
    for (let i = 0; i < 100; i++) {
      const row = await db.execution.findUniqueOrThrow({ where: { id }, include: { steps: true } });
      if (isTerminalStatus(row.status)) return row;
      await runNextExecution(db);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Execution did not finish');
  } finally {
    await db.$disconnect();
  }
}

import { BadRequestException, SetMetadata } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { executionStatuses, stoppableStatuses, workflowSchema, leadSchema } from '@eimax/workflow-schema';

/** Sessão resolvida pelo guard. `membershipId` e `displayName` registram quem parou uma execução. */
export type Access = {
  organizationId: string;
  role: string;
  userId?: string;
  membershipId: string;
  displayName: string;
};
export type AuthorizedRequest = { access: Access; headers: Record<string, string | string[] | undefined> };
export const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export const Roles = (...roles: string[]) => SetMetadata('roles', roles);
export const Public = () => SetMetadata('public', true);

export const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
  const result = schema.safeParse(body);
  if (!result.success)
    throw new BadRequestException({
      message: 'Confira os dados informados.',
      issues: result.error.issues.map((i) => ({ message: `${i.path.join('.')}: ${i.message}` })),
    });
  return result.data;
};

export const saveSchema = z.object({ revision: z.number().int().positive(), draft: workflowSchema }).strict();
export const revisionSchema = z.object({ revision: z.number().int().positive() }).strict();
/** Ativar/desativar: revisão própria do interruptor (`activationRevision`), não a do rascunho. */
export const activationSchema = z
  .object({ activationRevision: z.number().int().positive().max(2147483647) })
  .strict();
const dateRange = <T extends { from?: string; until?: string }>(value: T) =>
  !value.from || !value.until || new Date(value.from) < new Date(value.until);
const dateRangeIssue = { message: 'A data inicial deve ser anterior à data final.', path: ['until'] };
export const executionSearchSchema = z
  .object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    workflowId: z.string().trim().min(1).max(200).optional(),
    status: z.enum(executionStatuses).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
  .refine(dateRange, dateRangeIssue);
/** Parar em lote: estados paráveis e os mesmos filtros (e validação de datas) da busca. */
export const stopManySchema = z
  .object({
    statuses: z.array(z.enum(stoppableStatuses)).min(1).max(stoppableStatuses.length),
    projectId: z.string().trim().min(1).max(200).optional(),
    workflowId: z.string().trim().min(1).max(200).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
  .refine(dateRange, dateRangeIssue);
/** Parar uma execução não tem corpo: aceita ausente ou `{}`. */
export const stopOneSchema = z.object({}).strict().optional();
export const retrySchema = z.object({ mode: z.enum(['original', 'current']) }).strict();
export const simulateSchema = z
  .object({
    revision: z.number().int().positive(),
    lead: leadSchema,
    // Testar até este bloco: a simulação para no bloco escolhido (validado no servidor).
    targetNodeId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const executeSchema = z
  .object({
    lead: leadSchema,
    eventKey: z.string().trim().min(1).max(128).optional(),
    versionId: z.string().uuid().optional(),
  })
  .strict();

export const registerSchema = z
  .object({
    email: z.string().trim().email('E-mail inválido.').max(254),
    password: z.string().min(8, 'A senha deve conter no mínimo 8 caracteres.').max(200),
    cpf: z.string().trim().min(11, 'CPF incompleto.').max(18),
    companyName: z.string().trim().min(2, 'Nome da empresa deve ter no mínimo 2 caracteres.').max(120),
  })
  .strict();

export const loginSchema = z
  .object({
    email: z.string().trim().email('E-mail inválido.').max(254),
    password: z.string().min(1, 'Informe a senha.').max(200),
  })
  .strict();

export const json = (value: unknown) => value as Prisma.InputJsonValue;

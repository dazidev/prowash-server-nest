import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import * as bcrypt from 'bcrypt';
import type { Prisma } from '../generated/prisma/client/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { R2Service } from '../infrastructure/services/r2.service';
import { UserService } from './user.service';

const oldPassword = 'OldPassword123!';
const newPassword = 'NewPassword123!';
type Account = { id: string; name: string; lastname: string; password: string };
type State = {
  users: Account[];
  sessions: { userId: string; isRevoked: boolean }[];
  devices: { userId: string; isActive: boolean }[];
};

describe('Account updates', () => {
  let oldHash: string;
  let state: State;
  let service: UserService;
  const updatePassword =
    jest.fn<
      (args: {
        where: { id: string; password: string };
        data: { password: string };
      }) => Promise<{ count: number }>
    >();
  const revokeSessions =
    jest.fn<
      (args: {
        where: { userId: string };
        data: { isRevoked: boolean; revokedReason: string };
      }) => Promise<{ count: number }>
    >();
  const deactivateDevices =
    jest.fn<
      (args: {
        where: { userId: string };
        data: { isActive: boolean };
      }) => Promise<{ count: number }>
    >();
  const transaction = {
    user: { updateMany: updatePassword },
    userSession: { updateMany: revokeSessions },
    pushDevice: { updateMany: deactivateDevices },
  };
  const prisma = {
    user: {
      findUnique:
        jest.fn<(args: { where: { id: string } }) => Promise<Account | null>>(),
      update:
        jest.fn<
          (args: {
            where: { id: string };
            data: { name: string; lastname: string };
          }) => Promise<{ id: string; name: string; lastname: string }>
        >(),
    },
    $transaction:
      jest.fn<
        (
          operation: (tx: Prisma.TransactionClient) => Promise<unknown>,
        ) => Promise<unknown>
      >(),
  };
  const body = (currentPassword = oldPassword) => ({
    currentPassword,
    newPassword,
    repeatNewPassword: newPassword,
  });

  beforeAll(async () => {
    oldHash = await bcrypt.hash(oldPassword, 4);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    state = {
      users: [
        { id: 'a', name: 'Original', lastname: 'User', password: oldHash },
        { id: 'b', name: 'Other', lastname: 'User', password: oldHash },
      ],
      sessions: [
        { userId: 'a', isRevoked: false },
        { userId: 'a', isRevoked: false },
        { userId: 'b', isRevoked: false },
      ],
      devices: [
        { userId: 'a', isActive: true },
        { userId: 'a', isActive: true },
        { userId: 'b', isActive: true },
      ],
    };
    prisma.user.findUnique.mockImplementation(({ where }) => {
      const user = state.users.find((item) => item.id === where.id);
      return Promise.resolve(user ? { ...user } : null);
    });
    prisma.user.update.mockImplementation(({ where, data }) => {
      const user = state.users.find((item) => item.id === where.id)!;
      Object.assign(user, data);
      return Promise.resolve({
        id: user.id,
        name: user.name,
        lastname: user.lastname,
      });
    });
    updatePassword.mockImplementation(({ where, data }) => {
      const user = state.users.find(
        (item) => item.id === where.id && item.password === where.password,
      );
      if (user) user.password = data.password;
      return Promise.resolve({ count: user ? 1 : 0 });
    });
    revokeSessions.mockImplementation(({ where }) => {
      const sessions = state.sessions.filter(
        (item) => item.userId === where.userId,
      );
      sessions.forEach((item) => {
        item.isRevoked = true;
      });
      return Promise.resolve({ count: sessions.length });
    });
    deactivateDevices.mockImplementation(({ where }) => {
      const devices = state.devices.filter(
        (item) => item.userId === where.userId,
      );
      devices.forEach((item) => {
        item.isActive = false;
      });
      return Promise.resolve({ count: devices.length });
    });
    prisma.$transaction.mockImplementation(async (operation) => {
      const previous = structuredClone(state);
      try {
        return await operation(
          transaction as unknown as Prisma.TransactionClient,
        );
      } catch (error) {
        state = previous;
        throw error;
      }
    });
    service = new UserService(
      prisma as unknown as PrismaService,
      {} as R2Service,
    );
  });

  it('updates only the current profile without returning a password hash', async () => {
    const result = await service.updateProfile('a', {
      name: 'José',
      lastname: "O'Connor",
    });
    expect(result).toEqual({ id: 'a', name: 'José', lastname: "O'Connor" });
    expect(state.users[1].name).toBe('Other');
    expect(state.users[0].password).toBe(oldHash);
    expect(state.sessions.every((item) => !item.isRevoked)).toBe(true);
  });

  it('hashes the new password and revokes all of the current user sessions and push devices', async () => {
    expect(await service.changePassword('a', body())).toEqual({
      passwordChanged: true,
    });
    expect(await bcrypt.compare(newPassword, state.users[0].password)).toBe(
      true,
    );
    expect(await bcrypt.compare(oldPassword, state.users[0].password)).toBe(
      false,
    );
    expect(state.users[0].password).not.toBe(newPassword);
    expect(
      state.sessions
        .filter((item) => item.userId === 'a')
        .every((item) => item.isRevoked),
    ).toBe(true);
    expect(
      state.devices
        .filter((item) => item.userId === 'a')
        .every((item) => !item.isActive),
    ).toBe(true);
    expect(revokeSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ revokedReason: 'password_changed' }),
      }),
    );
    expect(state.sessions[2].isRevoked).toBe(false);
    expect(state.devices[2].isActive).toBe(true);
    expect(state.users[1].password).toBe(oldHash);
  });

  it('accepts the correct legacy password without imposing new complexity rules on it', async () => {
    state.users[0].password = await bcrypt.hash('legacy', 4);
    await service.changePassword('a', body('legacy'));
    expect(await bcrypt.compare(newPassword, state.users[0].password)).toBe(
      true,
    );
  });

  it('rejects an incorrect current password without making changes', async () => {
    await expect(service.changePassword('a', body('wrong'))).rejects.toThrow(
      'The current password is incorrect',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(state.users[0].password).toBe(oldHash);
  });

  it('rejects mismatched confirmation without making changes', async () => {
    await expect(
      service.changePassword('a', {
        ...body(),
        repeatNewPassword: 'DifferentPassword123!',
      }),
    ).rejects.toThrow('The new passwords do not match');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects reusing the current password', async () => {
    await expect(
      service.changePassword('a', {
        ...body(),
        newPassword: oldPassword,
        repeatNewPassword: oldPassword,
      }),
    ).rejects.toThrow('The new password must differ');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects multibyte passwords exceeding the bcrypt limit', async () => {
    const password = 'Aa1!' + 'é'.repeat(35);
    await expect(
      service.changePassword('a', {
        ...body(),
        newPassword: password,
        repeatNewPassword: password,
      }),
    ).rejects.toThrow('72 bytes');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rolls back the password and revocations when push deactivation fails', async () => {
    deactivateDevices.mockRejectedValueOnce(
      new Error('Device storage unavailable'),
    );
    await expect(service.changePassword('a', body())).rejects.toThrow(
      'Device storage unavailable',
    );
    expect(state.users[0].password).toBe(oldHash);
    expect(state.sessions.every((item) => !item.isRevoked)).toBe(true);
    expect(state.devices.every((item) => item.isActive)).toBe(true);
  });

  it('rejects a concurrent password replacement without revoking sessions', async () => {
    updatePassword.mockResolvedValueOnce({ count: 0 });
    await expect(service.changePassword('a', body())).rejects.toThrow(
      'Your password has changed',
    );
    expect(revokeSessions).not.toHaveBeenCalled();
    expect(deactivateDevices).not.toHaveBeenCalled();
  });
});

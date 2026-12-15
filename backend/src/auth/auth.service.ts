import { Injectable, UnauthorizedException, ConflictException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../db/prisma.service';
import { ChangePasswordDto, LoginDto, RegisterDto } from './dto';

@Injectable()
export class AuthService {
  constructor(private prisma: PrismaService, private jwt: JwtService) {}

  /** Write a sign-in / account entry to the system audit log (never blocks the action). */
  private async log(userId: number | null, action: string, detail: string | null) {
    try { await this.prisma.auditLog.create({ data: { memoId: null, userId, action, detail } }); } catch { /* noop */ }
  }

  async login(dto: LoginDto) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Trim the password too: mobile keyboards / autofill frequently append a stray
    // space, which otherwise fails the exact bcrypt comparison.
    const pw = (dto.password ?? '').trim();
    if (!user || !user.active || !bcrypt.compareSync(pw, user.passwordHash)) {
      const why = !user ? 'ไม่พบอีเมลนี้' : !user.active ? 'บัญชีถูกปิดใช้งาน' : 'รหัสผ่านไม่ถูกต้อง';
      await this.log(user?.id ?? null, 'login_failed', `${email} — ${why}`);
      throw new UnauthorizedException('Invalid email or password');
    }
    await this.log(user.id, 'login', email);
    const token = await this.jwt.signAsync({
      sub: user.id, role: user.role, companyId: user.companyId,
      departmentId: user.departmentId, name: user.name,
    });
    return {
      token,
      user: {
        id: user.id, name: user.name, email: user.email, role: user.role,
        companyId: user.companyId, departmentId: user.departmentId,
      },
    };
  }

  async changePassword(dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email.toLowerCase().trim() } });
    const current = (dto.currentPassword ?? '').trim();
    const next = (dto.newPassword ?? '').trim();
    if (!user || !bcrypt.compareSync(current, user.passwordHash)) {
      throw new UnauthorizedException('อีเมลหรือรหัสผ่านปัจจุบันไม่ถูกต้อง');
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: bcrypt.hashSync(next, 10) },
    });
    await this.log(user.id, 'password_changed', user.email);
    return { ok: true };
  }

  async me(userId: number) {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, role: true, companyId: true, departmentId: true },
    });
    return u;
  }

  async register(dto: RegisterDto, actorId?: number) {
    const passwordHash = bcrypt.hashSync(dto.password, 10);
    try {
      const u = await this.prisma.user.create({
        data: {
          companyId: dto.companyId,
          departmentId: dto.departmentId ?? null,
          employeeCode: dto.employeeCode,
          name: dto.name,
          email: dto.email.toLowerCase().trim(),
          passwordHash,
          role: dto.role as any,
          managerId: dto.managerId ?? null,
        },
      });
      await this.log(actorId ?? null, 'user_created', `${u.name} (${u.email}) · บทบาท ${u.role}`);
      return { id: u.id };
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException('อีเมลหรือรหัสพนักงานซ้ำกับผู้ใช้ที่มีอยู่แล้ว — กรุณาใช้รหัส/อีเมลใหม่');
      throw e;
    }
  }
}

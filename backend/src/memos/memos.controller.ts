import {
  Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Put, Query, Req, Res,
  UseGuards, UseInterceptors, UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { MemosService } from './memos.service';
import { PdfService } from './pdf.service';
import { ActionDto, BulkApproveDto, CreateMemoDto, ForwardDto, ReviewDto, SettleDto, SubstituteDto, UpdateMemoDto } from './dto/memo.dto';

@Controller('memos')
@UseGuards(JwtAuthGuard)
export class MemosController {
  constructor(private svc: MemosService, private pdf: PdfService) {}

  @Get()
  list(@Req() req: any, @Query() q: any) { return this.svc.list(req.user, q); }

  @Get('approvers')
  approvers(@Req() req: any) { return this.svc.approvers(req.user); }

  @Get(':id')
  getOne(@Req() req: any, @Param('id', ParseIntPipe) id: number) { return this.svc.getOne(req.user, id); }

  @Post()
  create(@Req() req: any, @Body() dto: CreateMemoDto) { return this.svc.create(req.user, dto); }

  @Put(':id')
  update(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: UpdateMemoDto) { return this.svc.update(req.user, id, dto); }

  @Delete(':id')
  remove(@Req() req: any, @Param('id', ParseIntPipe) id: number) { return this.svc.remove(req.user, id); }

  @Post(':id/submit')
  submit(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.submit(req.user, id, dto?.approverId); }

  @Post('bulk-approve')
  bulkApprove(@Req() req: any, @Body() dto: BulkApproveDto) { return this.svc.bulkApprove(req.user, dto.ids, dto.comment); }

  @Post(':id/approve')
  approve(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.approve(req.user, id, dto.comment, dto.next, dto.excludedItemIds); }

  @Post(':id/review')
  review(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ReviewDto) { return this.svc.setReviewed(req.user, id, dto.reviewed); }

  @Post(':id/reject')
  reject(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.reject(req.user, id, dto.comment); }

  @Post(':id/hold')
  hold(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.hold(req.user, id, dto.comment); }

  @Post(':id/forward')
  forward(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ForwardDto) { return this.svc.forward(req.user, id, dto.recipients); }

  @Post(':id/settle')
  settle(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: SettleDto) { return this.svc.settle(req.user, id, dto.actualAmount, dto.actualItems); }

  @Post(':id/cancel')
  cancel(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.cancel(req.user, id, dto?.comment); }

  @Post(':id/owner-approve')
  ownerApprove(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.ownerApprove(req.user, id, dto?.comment); }

  @Post(':id/override-status')
  overrideStatus(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.overrideStatus(req.user, id, (dto?.to || '') as any, dto?.comment); }

  @Post(':id/reject-reason')
  rejectReason(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: ActionDto) { return this.svc.updateRejectReason(req.user, id, dto?.comment); }

  @Post(':id/substitute')
  substitute(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Body() dto: SubstituteDto) { return this.svc.saveSubstitute(req.user, id, dto); }

  // ---- Attachments ----
  @Post(':id/attachments')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  uploadAttachment(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    @Body('itemId') itemId?: string,
  ) {
    const iid = itemId != null && itemId !== '' ? Number(itemId) : undefined;
    return this.svc.addAttachment(req.user, id, file as any, iid);
  }

  @Get(':id/attachments')
  listAttachments(@Req() req: any, @Param('id', ParseIntPipe) id: number) {
    return this.svc.listAttachments(req.user, id);
  }

  @Get(':id/attachments/:attId')
  async downloadAttachment(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Param('attId', ParseIntPipe) attId: number,
    @Res() res: Response,
    @Query('convert') convert?: string,
  ) {
    const att = await this.svc.getAttachment(req.user, id, attId);
    // Browsers can't display .heic/.heif (iPhone photos). When asked, convert to
    // JPEG on the server so the preview shows the image inline.
    const isHeic = /\.(heic|heif)$/i.test(att.filename || '') || /heic|heif/i.test(att.mimeType || '');
    if (convert === 'jpeg' && isHeic) {
      try {
        const heicConvert = (await import('heic-convert')).default as any;
        const jpeg: Buffer = await heicConvert({ buffer: Buffer.from(att.data as any), format: 'JPEG', quality: 0.9 });
        res.set({ 'Content-Type': 'image/jpeg', 'Content-Disposition': 'inline; filename="preview.jpg"' });
        res.send(Buffer.from(jpeg));
        return;
      } catch { /* fall through to the original bytes */ }
    }
    const asciiName = (att.filename || 'file').replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    res.set({
      'Content-Type': att.mimeType,
      'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(att.filename || 'file')}`,
    });
    res.send(Buffer.from(att.data as any));
  }

  @Delete(':id/attachments/:attId')
  deleteAttachment(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Param('attId', ParseIntPipe) attId: number) {
    return this.svc.deleteAttachment(req.user, id, attId);
  }

  // ---- PDF ----
  @Get(':id/pdf')
  async pdfInline(@Req() req: any, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const { memo, approvals } = await this.svc.getOne(req.user, id);
    const buf = await this.pdf.render({ memo, approvals });
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${memo.memoNo || 'memo'}.pdf"` });
    res.send(buf);
  }

  @Post(':id/pdf')
  async pdfGenerate(@Req() req: any, @Param('id', ParseIntPipe) id: number) {
    await this.svc.getOne(req.user, id);
    const base = process.env.APP_URL || '';
    return { url: `${base}/memos/${id}/pdf` };
  }
}

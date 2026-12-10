import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  CurrentUser,
  Roles,
  type AuthUser,
} from '../common/decorators/auth.decorators';
import {
  ApplyIncidentAdjustmentDto,
  CreateIncidentDto,
  SetIncidentStatusDto,
} from './dto/incidents.dto';
import { IncidentsService, MAX_INCIDENT_PHOTO_BYTES } from './incidents.service';

@Controller('incidents')
export class IncidentsController {
  constructor(private readonly incidents: IncidentsService) {}

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateIncidentDto) {
    return this.incidents.create(user, dto);
  }

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query('status') status?: string,
    @Query('orderId') orderId?: string,
  ) {
    return this.incidents.list(user, { status, orderId });
  }

  @Roles('ADMIN', 'SUPERVISOR')
  @Post(':id/status')
  setStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetIncidentStatusDto,
  ) {
    return this.incidents.setStatus(user, id, dto);
  }

  @Post(':id/photos')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_INCIDENT_PHOTO_BYTES, files: 1 },
    }),
  )
  uploadPhoto(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file?: { buffer: Buffer },
  ) {
    return this.incidents.uploadPhoto(user, id, file);
  }

  @Get(':id/photos/:photoId')
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async photo(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('photoId', ParseUUIDPipe) photoId: string,
  ) {
    const { data, mimeType } = await this.incidents.getPhoto(user, id, photoId);
    return new StreamableFile(data, { type: mimeType, disposition: 'inline' });
  }

  @Roles('ADMIN', 'SUPERVISOR')
  @Post(':id/apply-adjustment')
  applyAdjustment(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyIncidentAdjustmentDto,
  ) {
    return this.incidents.applyAdjustment(user, id, dto);
  }
}

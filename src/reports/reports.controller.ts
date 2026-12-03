import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser, Roles, type AuthUser } from '../common/decorators/auth.decorators';
import { ReportQueryDto } from './dto/reports.dto';
import { ReportsService } from './reports.service';

@Roles('ADMIN', 'SUPERVISOR')
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('summary')
  summary(@CurrentUser() actor: AuthUser, @Query() query: ReportQueryDto) {
    return this.reports.summary(actor, query);
  }

  @Get('orders')
  orders(@CurrentUser() actor: AuthUser, @Query() query: ReportQueryDto) {
    return this.reports.orders(actor, query);
  }
}

import { Controller, Get, Post, Body, Query } from '@nestjs/common';
import { AppService } from './app.service';

interface TimeOffRequestDto {
  employeeId: string;
  locationId: string;
  days: number;
}

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHealth() {
    return { status: 'ok', service: 'Time-Off Microservice' };
  }

  @Get('balance')
  async getBalance(@Query('employeeId') employeeId: string, @Query('locationId') locationId: string) {
    return this.appService.getBalance(employeeId, locationId);
  }

  @Post('request-time-off')
  async requestTimeOff(@Body() body: TimeOffRequestDto) {
    return this.appService.requestTimeOff(body.employeeId, body.locationId, body.days);
  }

  @Post('sync')
  async syncFromHCM() {
    return this.appService.syncFromHCM();
  }
}
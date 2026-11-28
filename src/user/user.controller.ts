import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Delete,
  ParseUUIDPipe,
  HttpCode,
} from '@nestjs/common';
import { UserService } from './user.service';
import { CreateUploadSignDto } from './dto/create-upload-sign.dto';
import { R2Service } from 'src/infrastructure/services/r2.service';
import { Auth, VerifiedAuth } from 'src/auth/decorators/auth.decorator';
import { CreateUserHouseDto } from './dto/create-user-house.dto';
import { AttachPhotoHouseDto } from './dto/attach-photo-house.dto';
import { GetUser } from 'src/auth/decorators';
import { CreatePackageOrderDto } from './dto/create-package-order.dto';
import { RespondUserQuoteDto } from './dto/respond-user-quote.dto';
import { RegisterPushDeviceDto } from './dto/register-push-device.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ChangePasswordDto } from './dto/change-password.dto';

@VerifiedAuth()
@Controller('user')
export class UserController {
  constructor(
    private readonly userService: UserService,
    private readonly r2Service: R2Service,
  ) {}

  @Patch('profile')
  updateProfile(@GetUser('id') userId: string, @Body() dto: UpdateProfileDto) {
    return this.userService.updateProfile(userId, dto);
  }

  @Patch('password')
  changePassword(
    @GetUser('id') userId: string,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.userService.changePassword(userId, dto);
  }

  @Post('push-device')
  @HttpCode(200)
  registerPushDevice(
    @GetUser('id') userId: string,
    @GetUser('sessionId') sessionId: string | undefined,
    @Body() dto: RegisterPushDeviceDto,
  ) {
    return this.userService.registerPushDevice(userId, sessionId, dto);
  }

  @Delete('push-device')
  deactivatePushDevice(
    @GetUser('id') userId: string,
    @GetUser('sessionId') sessionId: string | undefined,
  ) {
    return this.userService.deactivatePushDevice(userId, sessionId);
  }

  @Get('houses')
  getUserHouses(@GetUser('id') id: string) {
    return this.userService.getUserHouses(id);
  }

  @Post('house')
  createUserHouse(
    @GetUser('id') id: string,
    @Body() createUserHouseDto: CreateUserHouseDto,
  ) {
    return this.userService.createUserHouse(id, createUserHouseDto);
  }

  @Post('uploads-sign')
  createHouseImageUploadSign(
    @GetUser('id') id: string,
    @Body() createUploadSignDto: CreateUploadSignDto,
  ) {
    return this.r2Service.createSignedUploadUrl({
      userId: id,
      mime: createUploadSignDto.mime,
      ext: createUploadSignDto.ext,
      size: createUploadSignDto.size,
    });
  }

  @Post('house/:houseId/photo-attach')
  attachPhotoUserHouse(
    @GetUser('id') userId: string,
    @Param('houseId', ParseUUIDPipe) houseId: string,
    @Body() attachPhotoHouseDto: AttachPhotoHouseDto,
  ) {
    return this.userService.attachPhotoUserHouse(
      userId,
      houseId,
      attachPhotoHouseDto,
    );
  }

  @Delete('house/:houseId')
  deleteUserHouse(
    @GetUser('id') id: string,
    @Param('houseId', ParseUUIDPipe) houseId: string,
  ) {
    return this.userService.deleteUserHouse(houseId, id);
  }

  @Post('order-package/:houseId')
  createPackageOrder(
    @GetUser('id') id: string,
    @Param('houseId', ParseUUIDPipe) houseId: string,
    @Body() createPackageOrderDto: CreatePackageOrderDto,
  ) {
    return this.userService.createPackageOrder(
      id,
      houseId,
      createPackageOrderDto,
    );
  }

  @Get('quotes')
  getUserQuotes(@GetUser('id') id: string) {
    return this.userService.getUserQuotes(id);
  }

  @Patch('quotes/:quoteId/response')
  @Auth()
  respondUserQuote(
    @GetUser('id') userId: string,
    @Param('quoteId', ParseUUIDPipe) quoteId: string,
    @Body() dto: RespondUserQuoteDto,
  ) {
    return this.userService.respondUserQuote(userId, quoteId, dto);
  }
}

import { IsUUID } from 'class-validator';

export class CreatePackageOrderDto {
  @IsUUID()
  readonly packageId!: string;

  @IsUUID()
  readonly packagePriceId!: string;
}

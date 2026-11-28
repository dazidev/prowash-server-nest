import { IsString, Matches } from 'class-validator';

export class VerifyEmailCodeDto {
  @IsString()
  @Matches(/^\d{6}$/, {
    message: 'Code must be exactly 6 digits',
  })
  readonly code!: string;
}

import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsOptional, IsString } from 'class-validator';
import type {
  HistoricalRangeDays,
  HnSource,
  ResearchDepth,
  ResearchScope,
} from '../../hacker-news/hacker-news.types';

export class RunResearchDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @ArrayUnique()
  @IsIn(['top', 'new', 'ask', 'show'], { each: true })
  sources?: HnSource[];

  @IsOptional()
  @IsIn(['quick', 'standard', 'deep'])
  depth?: ResearchDepth;

  @IsOptional()
  @IsIn(['current', 'historical'])
  scope?: ResearchScope;

  @IsOptional()
  @IsIn([7, 30, 90])
  historicalRangeDays?: HistoricalRangeDays;

  @IsOptional()
  @IsString()
  monitorId?: string;

  @IsOptional()
  @IsString()
  monitorName?: string;
}

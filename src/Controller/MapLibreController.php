<?php

namespace App\Controller;

use App\Service\VelibApiService;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\Routing\Attribute\Route;

final class MapLibreController extends AbstractController
{
    #[Route('/api/velib/stations', name: 'api_velib_stations', methods: ['GET'])]
    public function stations(VelibApiService $velibApiService): JsonResponse
    {
        return $this->json($velibApiService->getStationsWithMetadata());
    }
}
